import { Hono, type Context } from "hono"
import { bodyLimit } from "hono/body-limit"
import { compress } from "hono/compress"
import { serveStatic } from "hono/bun"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync, gunzipSync } from "node:zlib"
import type {
  PublicLiveUpdate,
  PublicMessagePage,
  PublicShareResponse,
  ShareKind,
} from "../../../shared/types"
import { config } from "./config"
import { authenticate } from "./auth"
import {
  checkpoint,
  db,
  dbSize,
  deleteOldTombstones,
  expireShare,
  findActiveBySessionKey,
  findActiveSharesBySessionKey,
  findAnyActiveBySessionKey,
  findById,
  randomShareId,
  sessionKey,
  vacuum,
  type ShareRow,
} from "./db"
import {
  ShareSnapshotSchema,
  buildLiveView,
  buildPageView,
  buildShareView,
  compactSnapshotForMarkdown,
  searchSnapshot,
  stripSessionId,
  viewStats,
  type ValidShareSnapshot,
} from "./payload"
import { renderMarkdown, type MarkdownStats } from "./markdown"
import { rateLimit } from "./ratelimit"
import {
  SYNC_CLOCK_SKEW_MS,
  SYNC_NONCE_TTL_MS,
  parsePublicKey,
  sha256Hex,
  syncSignatureMessage,
  verifySignature,
} from "./signature"
import { processPurgeQueue, purgeNow } from "./cloudflare"
import {
  broadcastUpdate,
  closeAllLive,
  registerLiveRoutes,
  revokeLive,
  websocket,
} from "./live"
import {
  errorPage,
  escapeHtml,
  goneHeaders,
  noStore,
  notFoundPage,
  publicApiHeaders,
  shellHeaders,
} from "./render"

const app = new Hono()
const SHARE_API_VERSION = "3"
const viewerDir = join(import.meta.dir, "../../dist/viewer")
const viewerIndex = join(viewerDir, "index.html")
const revokedIds = new Map<string, { expiresAt: number; kind: ShareKind }>()
const usedNonces = new Map<string, number>()

let viewerHtmlCache: string | undefined
function readViewerHtml() {
  if (viewerHtmlCache === undefined) viewerHtmlCache = readFileSync(viewerIndex, "utf8")
  return viewerHtmlCache
}

async function readJsonBody(c: Context) {
  const encoding = c.req.header("content-encoding") ?? ""
  if (encoding.toLowerCase().includes("gzip")) {
    const raw = Buffer.from(await c.req.arrayBuffer())
    try {
      return JSON.parse(gunzipSync(raw).toString("utf8"))
    } catch {
      // Cloudflare may decompress the request but leave the header in place.
      return JSON.parse(raw.toString("utf8"))
    }
  }
  return c.req.json()
}

async function readDecodedBody(c: Context) {
  const raw = Buffer.from(await c.req.arrayBuffer())
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    return gunzipSync(raw)
  }
  return raw
}

function now() {
  return Date.now()
}

function publicUrl(id: string) {
  return `${config.publicBaseUrl}/s/${id}`
}

function markdownUrl(id: string) {
  return `${config.publicBaseUrl}/s/${id}.md`
}

function shareUrl(id: string, kind: ShareKind) {
  return kind === "md" ? markdownUrl(id) : publicUrl(id)
}

function apiUrl(id: string) {
  return `${config.publicBaseUrl}/api/public/shares/${id}`
}

function cacheUrls(id: string, kind: ShareKind) {
  return kind === "md" ? [markdownUrl(id)] : [apiUrl(id), publicUrl(id)]
}

function parseKind(value: unknown): ShareKind | undefined {
  return value === "web" || value === "md" ? value : undefined
}

function rowKind(row: Pick<ShareRow, "kind">): ShareKind {
  return row.kind === "md" ? "md" : "web"
}

function isRevoked(id: string, kind: ShareKind) {
  return revokedIds.get(id)?.kind === kind
}

function snapshotForStorage(snapshot: ValidShareSnapshot, kind: ShareKind) {
  const stored = stripSessionId(snapshot)
  return kind === "md" ? compactSnapshotForMarkdown(stored) : stored
}

function markdownStats(snapshot: ValidShareSnapshot): MarkdownStats {
  const stats = viewStats(snapshot)
  return { turns: stats.turns, messages: stats.messages, tools: stats.tools }
}

function parseMarkdownStats(raw: string | null | undefined): MarkdownStats | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as Partial<MarkdownStats> | null
    if (
      !value ||
      !Number.isInteger(value.turns) ||
      !Number.isInteger(value.messages) ||
      !Number.isInteger(value.tools) ||
      (value.turns as number) < 0 ||
      (value.messages as number) < 0 ||
      (value.tools as number) < 0
    ) {
      return undefined
    }
    return {
      turns: value.turns as number,
      messages: value.messages as number,
      tools: value.tools as number,
    }
  } catch {
    return undefined
  }
}

async function fetchForWarmup(url: string, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": "opencode-session-share/warmup" },
        signal: AbortSignal.timeout(180_000),
      })
      await response.arrayBuffer()
      return
    } catch (error) {
      if (attempt === attempts) {
        console.warn("cache warmup failed", { url, attempts, error: String(error) })
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 5_000))
    }
  }
}

async function warmCache(id: string, kind: ShareKind = "web") {
  const urls =
    kind === "md"
      ? [markdownUrl(id)]
      : config.edgeCache
        ? [publicUrl(id), apiUrl(id)]
        : [publicUrl(id)]
  await Promise.allSettled(urls.map(fetchForWarmup))
}

/**
 * Hashed viewer assets are immutable and cached at the edge for a year, but a
 * fresh deploy introduces new filenames. Warm them in the background so the
 * first viewer does not have to pull the JS/CSS through the slow Tunnel.
 */
async function warmViewerAssets() {
  try {
    const html = readViewerHtml()
    const assets = [...new Set(html.match(/\/assets\/[^"' ]+/g) ?? [])]
    await Promise.allSettled(assets.map((asset) => fetchForWarmup(`${config.publicBaseUrl}${asset}`)))
  } catch (error) {
    console.warn("viewer asset warmup skipped", error)
  }
}

function clientIp(c: Parameters<typeof app.request>[0] | any) {
  return (
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  )
}

function ttlMs(input: unknown) {
  const seconds =
    typeof input === "number" && Number.isFinite(input) ? Math.round(input) : config.defaultTtlMs / 1000
  const clamped = Math.max(60, Math.min(seconds, config.maxTtlMs / 1000))
  return clamped * 1000
}

function readSnapshot(row: ShareRow): ValidShareSnapshot | null {
  if (!row.payload) return null
  try {
    const text =
      row.payload_encoding === "gzip"
        ? gunzipSync(row.payload).toString("utf8")
        : new TextDecoder().decode(row.payload)
    return ShareSnapshotSchema.parse(JSON.parse(text))
  } catch (error) {
    console.error("failed to read share snapshot", { id: row.id, error })
    return null
  }
}

function publicPayload(row: ShareRow): PublicShareResponse | null {
  const snapshot = readSnapshot(row)
  if (!snapshot) return null
  const view = buildShareView(snapshot, config.viewMaxBytes)
  return {
    ...snapshot,
    messages: view.messages,
    page: {
      start: view.start,
      end: view.end,
      total: view.total,
      hasBefore: view.hasBefore,
      hasAfter: view.hasAfter,
      bytes: view.bytes,
    },
    index: view.index,
    privacy: view.privacy,
    stats: view.stats,
    limits: { viewMaxBytes: config.viewMaxBytes },
    id: row.id,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  }
}

function pagePayload(
  row: ShareRow,
  cursor: { start?: number; before?: number; around?: number },
): PublicMessagePage | null {
  const snapshot = readSnapshot(row)
  if (!snapshot) return null
  const view = buildPageView(snapshot, config.viewMaxBytes, cursor)
  return {
    messages: view.messages,
    page: {
      start: view.start,
      end: view.end,
      total: view.total,
      hasBefore: view.hasBefore,
      hasAfter: view.hasAfter,
      bytes: view.bytes,
    },
    privacy: view.privacy,
    limits: { viewMaxBytes: config.viewMaxBytes },
    updatedAt: row.updated_at,
  }
}

function livePayload(
  snapshot: ValidShareSnapshot,
  id: string,
  updatedAt: number,
  expiresAt: number,
): PublicLiveUpdate {
  const view = buildLiveView(snapshot)
  return {
    id,
    updatedAt,
    expiresAt,
    title: snapshot.title,
    createdAt: snapshot.createdAt,
    source: snapshot.source,
    session: snapshot.session,
    stats: view.stats,
    index: view.index,
    privacy: view.privacy,
    total: view.total,
  }
}

async function revokeShare(id: string) {
  const row = findById(id)
  if (!row) return { revoked: false, id, cachePurge: "skipped" as const }
  if (row.revoked_at) return { revoked: false, id, cachePurge: "skipped" as const }

  const kind = rowKind(row)
  revokedIds.set(id, { expiresAt: now(), kind })
  expireShare(id, now())
  checkpoint()
  if (kind === "web") revokeLive(id)

  const purge = await purgeNow(cacheUrls(id, kind))
  const cachePurge = purge === "ok" ? "ok" : purge === "disabled" ? "disabled" : "queued"
  return { revoked: true, id, cachePurge }
}

app.use("*", async (c, next) => {
  await next()
  // These routes set their own cache policy.
  if (
    c.req.path.startsWith("/assets/") ||
    c.req.path.startsWith("/s/") ||
    c.req.path.startsWith("/api/public/shares/") ||
    c.req.path === "/favicon.svg" ||
    c.req.path === "/robots.txt"
  ) {
    return
  }
  for (const [key, value] of Object.entries(noStore())) c.header(key, value)
})

app.use(compress())

app.use(
  "/api/*",
  bodyLimit({
    maxSize: config.maxBytes,
    onError: (c) =>
      c.json({ error: "payload_too_large", requestId: c.get("requestId") }, 413, noStore()),
  }),
)

app.use(
  "/assets/*",
  serveStatic({
    root: viewerDir,
    onFound: (_path, c) => {
      c.header("cache-control", "public, max-age=31536000, immutable")
    },
  }),
)

app.get(
  "/favicon.svg",
  serveStatic({
    root: viewerDir,
    onFound: (_path, c) => c.header("cache-control", "public, max-age=86400"),
  }),
)

app.get("/robots.txt", (c) => {
  c.header("content-type", "text/plain; charset=utf-8")
  c.header("cache-control", "public, max-age=86400")
  return c.body("User-agent: *\nDisallow: /\n")
})

app.use("/api/*", async (c, next) => {
  await next()
  c.header("x-share-api-version", SHARE_API_VERSION)
  c.header("x-share-capabilities", "markdown")
})

app.get("/healthz", (c) => {
  try {
    db.query("SELECT 1").get()
    return c.json(
      {
        ok: true,
        apiVersion: SHARE_API_VERSION,
        shares: db.query("SELECT COUNT(*) as count FROM shares").get(),
      },
      200,
      noStore(),
    )
  } catch (error) {
    return c.json({ ok: false, error: String(error) }, 503, noStore())
  }
})

app.get("/api/shares/by-session/:sessionID", async (c) => {
  const auth = authenticate(c)
  if (!auth) return c.json({ error: "unauthorized" }, 401, noStore())
  if (!rateLimit(`api:${auth.keyId}`, 600, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const sessionID = c.req.param("sessionID")
  const kindParam = c.req.query("kind")
  const kind = kindParam === undefined ? "web" : parseKind(kindParam)
  if (!kind) return c.json({ error: "invalid_kind" }, 400, noStore())
  const key = sessionKey(sessionID)
  const active = findActiveBySessionKey(key, kind)
  if (active) {
    return c.json(
      {
        share: {
          id: active.id,
          url: shareUrl(active.id, kind),
          expiresAt: active.expires_at,
          updatedAt: active.updated_at,
        },
      },
      200,
      noStore(),
    )
  }

  const stale = findAnyActiveBySessionKey(key, kind)
  if (stale && stale.expires_at <= now()) await revokeShare(stale.id)
  return c.json({ share: null }, 200, noStore())
})

app.post("/api/shares", async (c) => {
  const auth = authenticate(c)
  if (!auth) return c.json({ error: "unauthorized" }, 401, noStore())
  if (!rateLimit(`api:${auth.keyId}`, 600, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  let body: unknown
  try {
    body = await readJsonBody(c)
  } catch {
    return c.json({ error: "invalid_json" }, 400, noStore())
  }

  const publicKeyInput =
    body && typeof body === "object" && "publicKey" in body
      ? (body as { publicKey?: unknown }).publicKey
      : undefined
  if (typeof publicKeyInput !== "string" || !parsePublicKey(publicKeyInput)) {
    return c.json({ error: "invalid_public_key" }, 400, noStore())
  }

  const snapshotInput =
    body && typeof body === "object" && "snapshot" in body
      ? (body as { snapshot: unknown }).snapshot
      : body
  const parsed = ShareSnapshotSchema.safeParse(snapshotInput)
  if (!parsed.success) {
    return c.json(
      {
        error: "invalid_payload",
        issues: parsed.error.issues.slice(0, 20).map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      400,
      noStore(),
    )
  }

  const snapshot = parsed.data
  if (!snapshot.session.id) {
    return c.json({ error: "invalid_payload", issues: [{ path: "session.id", message: "Required" }] }, 400, noStore())
  }
  const kindInput =
    body && typeof body === "object" && "kind" in body
      ? (body as { kind?: unknown }).kind
      : undefined
  const kind = kindInput === undefined ? "web" : parseKind(kindInput)
  if (!kind) return c.json({ error: "invalid_kind" }, 400, noStore())
  const original = snapshot as ValidShareSnapshot
  const mdStatsJson = kind === "md" ? JSON.stringify(markdownStats(original)) : null
  const stored = snapshotForStorage(original, kind)
  const storedRaw = JSON.stringify(stored)
  const compressed = gzipSync(Buffer.from(storedRaw), { level: 6 })
  const payloadHash = sha256Hex(storedRaw)
  const key = sessionKey(snapshot.session.id)
  const current = now()
  const requestedTtl =
    body && typeof body === "object" && "ttlSeconds" in body
      ? (body as { ttlSeconds?: unknown }).ttlSeconds
      : undefined
  const expiresAt = current + ttlMs(requestedTtl)

  if (dbSize() > config.dbMaxBytes) {
    return c.json({ error: "storage_full" }, 507, noStore())
  }

  const stale = findAnyActiveBySessionKey(key, kind)
  if (stale && stale.expires_at <= current) await revokeShare(stale.id)

  const existing = findActiveBySessionKey(key, kind)
  const id = existing?.id ?? randomShareId()
  const version = (existing?.version ?? 0) + 1
  const compressedBytes = new Uint8Array(compressed)

  db.transaction(() => {
    if (existing) {
      db.run(
        `UPDATE shares
            SET key_id = ?, title = ?, payload = ?, payload_encoding = 'gzip',
                payload_hash = ?, sync_secret_hash = NULL, sync_public_key = ?,
                size_bytes = ?, stored_bytes = ?, version = ?, updated_at = ?,
                last_sync_at = ?, expires_at = ?, md_stats = ?
          WHERE id = ?`,
        [
          auth.keyId,
          stored.title,
          compressedBytes,
          payloadHash,
          publicKeyInput,
          Buffer.byteLength(storedRaw),
          compressed.byteLength,
          version,
          current,
          current,
          expiresAt,
          mdStatsJson,
          id,
        ],
      )
    } else {
      db.run(
        `INSERT INTO shares
          (id, session_key, kind, key_id, title, payload, payload_encoding, payload_hash,
           sync_secret_hash, sync_public_key, size_bytes, stored_bytes, version,
           created_at, updated_at, last_sync_at, expires_at, md_stats)
         VALUES (?, ?, ?, ?, ?, ?, 'gzip', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          key,
          kind,
          auth.keyId,
          stored.title,
          compressedBytes,
          payloadHash,
          publicKeyInput,
          Buffer.byteLength(storedRaw),
          compressed.byteLength,
          version,
          current,
          current,
          current,
          expiresAt,
          mdStatsJson,
        ],
      )
    }
  })()

  if (kind === "web") broadcastUpdate(id, livePayload(stored, id, current, expiresAt))
  if (existing) {
    void (async () => {
      const purged = await purgeNow(cacheUrls(id, kind))
      if (purged === "ok" || purged === "disabled") await warmCache(id, kind)
    })()
  } else {
    void warmCache(id, kind)
  }

  return c.json(
    {
      id,
      url: shareUrl(id, kind),
      updated: !!existing,
      version,
      expiresAt,
    },
    200,
    noStore(),
  )
})

app.post("/api/shares/:id/sync", async (c) => {
  const id = c.req.param("id")
  if (!rateLimit(`sync:${id}`, 4, 1000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const row = findById(id)
  if (!row || row.revoked_at) return c.json({ error: "not_found" }, 410, noStore())
  if (row.expires_at <= now()) {
    await revokeShare(id)
    return c.json({ error: "expired" }, 410, noStore())
  }
  if (!row.sync_public_key) {
    return c.json({ error: "share_requires_new_key" }, 409, noStore())
  }
  const publicKey = parsePublicKey(row.sync_public_key)
  if (!publicKey) {
    return c.json({ error: "invalid_public_key" }, 500, noStore())
  }

  let decoded: Buffer
  try {
    decoded = await readDecodedBody(c)
  } catch {
    return c.json({ error: "invalid_body" }, 400, noStore())
  }
  if (decoded.length === 0) {
    return c.json({ error: "invalid_body" }, 400, noStore())
  }

  const timestamp = c.req.header("x-share-timestamp") ?? ""
  const nonce = c.req.header("x-share-nonce") ?? ""
  const signature = c.req.header("x-share-signature")
  const parsedTimestamp = Number(timestamp)
  if (
    !/^\d{13}$/.test(timestamp) ||
    !Number.isFinite(parsedTimestamp) ||
    Math.abs(Date.now() - parsedTimestamp) > SYNC_CLOCK_SKEW_MS
  ) {
    return c.json({ error: "invalid_timestamp" }, 401, noStore())
  }
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) {
    return c.json({ error: "invalid_nonce" }, 401, noStore())
  }
  const nonceKey = `${id}:${nonce}`
  if (usedNonces.has(nonceKey)) {
    return c.json({ error: "replayed_nonce" }, 401, noStore())
  }

  const bodyHash = sha256Hex(decoded)
  const message = syncSignatureMessage(c.req.path, timestamp, nonce, bodyHash)
  if (!verifySignature(publicKey, signature, message)) {
    return c.json({ error: "invalid_signature" }, 401, noStore())
  }
  usedNonces.set(nonceKey, Date.now() + SYNC_NONCE_TTL_MS)

  let body: unknown
  try {
    body = JSON.parse(decoded.toString("utf8"))
  } catch {
    return c.json({ error: "invalid_json" }, 400, noStore())
  }
  const snapshotInput =
    body && typeof body === "object" && "snapshot" in body
      ? (body as { snapshot: unknown }).snapshot
      : body
  const parsed = ShareSnapshotSchema.safeParse(snapshotInput)
  if (!parsed.success) {
    return c.json({ error: "invalid_payload" }, 400, noStore())
  }

  if (!parsed.data.session.id) {
    return c.json({ error: "invalid_payload" }, 400, noStore())
  }
  const kind = rowKind(row)
  const original = parsed.data as ValidShareSnapshot
  const mdStatsJson = kind === "md" ? JSON.stringify(markdownStats(original)) : null
  const stored = snapshotForStorage(original, kind)
  const storedRaw = JSON.stringify(stored)
  const payloadHash = sha256Hex(storedRaw)
  if (payloadHash === row.payload_hash && (row.md_stats ?? null) === mdStatsJson) {
    return c.json({ ok: true, changed: false }, 200, noStore())
  }

  const compressed = gzipSync(Buffer.from(storedRaw), { level: 6 })
  const current = now()
  db.run(
    `UPDATE shares
        SET payload = ?, payload_encoding = 'gzip', payload_hash = ?,
            size_bytes = ?, stored_bytes = ?, md_stats = ?, updated_at = ?, last_sync_at = ?
      WHERE id = ? AND revoked_at IS NULL`,
    [
      new Uint8Array(compressed),
      payloadHash,
      Buffer.byteLength(storedRaw),
      compressed.byteLength,
      mdStatsJson,
      current,
      current,
      id,
    ],
  )
  if (kind === "web") {
    broadcastUpdate(id, livePayload(stored as ValidShareSnapshot, id, current, row.expires_at))
  }
  return c.json({ ok: true, changed: true }, 200, noStore())
})

app.post("/api/shares/revoke", async (c) => {
  const auth = authenticate(c)
  if (!auth) return c.json({ error: "unauthorized" }, 401, noStore())
  if (!rateLimit(`api:${auth.keyId}`, 600, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  let body: { sessionID?: unknown; kind?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: "invalid_json" }, 400, noStore())
  }
  if (typeof body.sessionID !== "string" || !body.sessionID) {
    return c.json({ error: "invalid_session" }, 400, noStore())
  }
  const kind = body.kind === undefined ? undefined : parseKind(body.kind)
  if (body.kind !== undefined && !kind) {
    return c.json({ error: "invalid_kind" }, 400, noStore())
  }

  const key = sessionKey(body.sessionID)
  const rows = kind
    ? [findAnyActiveBySessionKey(key, kind)].filter((row): row is ShareRow => row !== null)
    : findActiveSharesBySessionKey(key)
  if (!rows.length) return c.json({ revoked: false }, 200, noStore())
  const results = []
  for (const row of rows) results.push(await revokeShare(row.id))
  if (results.length === 1) return c.json(results[0], 200, noStore())
  const cachePurge = results.some((result) => result.cachePurge === "queued")
    ? "queued"
    : results.some((result) => result.cachePurge === "ok")
      ? "ok"
      : results.some((result) => result.cachePurge === "disabled")
        ? "disabled"
        : "skipped"
  return c.json(
    {
      revoked: results.some((result) => result.revoked),
      revokedCount: results.filter((result) => result.revoked).length,
      cachePurge,
    },
    200,
    noStore(),
  )
})

app.delete("/api/shares/:id", async (c) => {
  const auth = authenticate(c)
  if (!auth) return c.json({ error: "unauthorized" }, 401, noStore())
  if (!rateLimit(`api:${auth.keyId}`, 600, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }
  const result = await revokeShare(c.req.param("id"))
  return c.json(result, 200, noStore())
})

app.get("/api/public/shares/:id", async (c) => {
  const id = c.req.param("id")
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.json({ error: "not_found" }, 404, noStore())
  if (isRevoked(id, "web")) return c.json({ error: "gone" }, 410, goneHeaders())

  if (!rateLimit(`public:${clientIp(c)}`, 120, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const row = findById(id)
  if (!row || rowKind(row) !== "web") return c.json({ error: "not_found" }, 404, noStore())
  if (row.revoked_at || row.expires_at <= now()) {
    if (!row.revoked_at) await revokeShare(id)
    return c.json({ error: "gone" }, 410, goneHeaders())
  }
  const payload = publicPayload(row)
  if (!payload) return c.json({ error: "invalid_snapshot" }, 500, noStore())
  if (config.trackViews) {
    db.run("UPDATE shares SET last_sync_at = last_sync_at WHERE id = ?", [id])
  }
  const fresh = c.req.query("fresh") !== undefined
  return c.json(payload, 200, fresh ? noStore() : publicApiHeaders(config.edgeCache))
})

app.get("/api/public/shares/:id/status", async (c) => {
  const id = c.req.param("id")
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.json({ error: "not_found" }, 404, noStore())
  if (isRevoked(id, "web")) return c.json({ error: "gone" }, 410, goneHeaders())
  if (!rateLimit(`public-status:${clientIp(c)}`, 120, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const row = findById(id)
  if (!row || rowKind(row) !== "web") return c.json({ error: "not_found" }, 404, noStore())
  if (row.revoked_at || row.expires_at <= now()) {
    if (!row.revoked_at) await revokeShare(id)
    return c.json({ error: "gone" }, 410, goneHeaders())
  }

  return c.json(
    {
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    },
    200,
    noStore(),
  )
})

app.get("/api/public/shares/:id/messages", async (c) => {
  const id = c.req.param("id")
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.json({ error: "not_found" }, 404, noStore())
  if (isRevoked(id, "web")) return c.json({ error: "gone" }, 410, goneHeaders())
  if (!rateLimit(`public:${clientIp(c)}`, 120, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const row = findById(id)
  if (!row || rowKind(row) !== "web") return c.json({ error: "not_found" }, 404, noStore())
  if (row.revoked_at || row.expires_at <= now()) {
    if (!row.revoked_at) await revokeShare(id)
    return c.json({ error: "gone" }, 410, goneHeaders())
  }

  const startRaw = c.req.query("start")
  const beforeRaw = c.req.query("before")
  const aroundRaw = c.req.query("around")
  if ([startRaw, beforeRaw, aroundRaw].filter((value) => value !== undefined).length > 1) {
    return c.json({ error: "invalid_cursor" }, 400, noStore())
  }
  const start = startRaw === undefined ? undefined : Number(startRaw)
  const before = beforeRaw === undefined ? undefined : Number(beforeRaw)
  const around = aroundRaw === undefined ? undefined : Number(aroundRaw)
  if (
    (start !== undefined && (!Number.isInteger(start) || start < 0)) ||
    (before !== undefined && (!Number.isInteger(before) || before < 0)) ||
    (around !== undefined && (!Number.isInteger(around) || around < 0))
  ) {
    return c.json({ error: "invalid_cursor" }, 400, noStore())
  }

  const payload = pagePayload(row, { start, before, around })
  if (!payload) return c.json({ error: "invalid_snapshot" }, 500, noStore())
  return c.json(payload, 200, noStore())
})

app.get("/api/public/shares/:id/search", async (c) => {
  const id = c.req.param("id")
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.json({ error: "not_found" }, 404, noStore())
  if (isRevoked(id, "web")) return c.json({ error: "gone" }, 410, goneHeaders())
  if (!rateLimit(`public-search:${clientIp(c)}`, 120, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const row = findById(id)
  if (!row || rowKind(row) !== "web") return c.json({ error: "not_found" }, 404, noStore())
  if (row.revoked_at || row.expires_at <= now()) {
    if (!row.revoked_at) await revokeShare(id)
    return c.json({ error: "gone" }, 410, goneHeaders())
  }

  const query = (c.req.query("q") ?? "").trim()
  if (!query || query.length > 200) {
    return c.json({ error: "invalid_query" }, 400, noStore())
  }
  const snapshot = readSnapshot(row)
  if (!snapshot) return c.json({ error: "invalid_snapshot" }, 500, noStore())
  return c.json(
    {
      query,
      total: snapshot.messages.length,
      results: searchSnapshot(snapshot, query),
    },
    200,
    noStore(),
  )
})

app.get("/api/public/shares/:id/parts/:messageIndex/:partIndex", async (c) => {
  const id = c.req.param("id")
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.json({ error: "not_found" }, 404, noStore())
  if (isRevoked(id, "web")) return c.json({ error: "gone" }, 410, goneHeaders())

  if (!rateLimit(`public:${clientIp(c)}`, 120, 60_000)) {
    return c.json({ error: "rate_limited" }, 429, noStore())
  }

  const row = findById(id)
  if (!row || rowKind(row) !== "web") return c.json({ error: "not_found" }, 404, noStore())
  if (row.revoked_at || row.expires_at <= now()) {
    if (!row.revoked_at) await revokeShare(id)
    return c.json({ error: "gone" }, 410, goneHeaders())
  }

  const messageIndex = Number(c.req.param("messageIndex"))
  const partIndex = Number(c.req.param("partIndex"))
  if (
    !Number.isInteger(messageIndex) ||
    messageIndex < 0 ||
    !Number.isInteger(partIndex) ||
    partIndex < 0
  ) {
    return c.json({ error: "not_found" }, 404, noStore())
  }

  const snapshot = readSnapshot(row)
  if (!snapshot) return c.json({ error: "invalid_snapshot" }, 500, noStore())
  const message = snapshot.messages[messageIndex]
  if (!message || message.role !== "assistant") {
    return c.json({ error: "not_found" }, 404, noStore())
  }
  const part = message.content[partIndex]
  if (!part || (part.type !== "tool" && part.type !== "reasoning")) {
    return c.json({ error: "not_found" }, 404, noStore())
  }

  return c.json({ part }, 200, publicApiHeaders(config.edgeCache))
})

app.get("/s/:file{[A-Za-z0-9_-]+\\.md}", async (c) => {
  const file = c.req.param("file") ?? ""
  const id = file.slice(0, -3)
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.text("Not found\n", 404, noStore())
  if (isRevoked(id, "md")) return c.text("Share unavailable\n", 410, goneHeaders())
  if (!rateLimit(`public:${clientIp(c)}`, 120, 60_000)) {
    return c.text("Rate limited\n", 429, noStore())
  }

  const row = findById(id)
  if (!row || rowKind(row) !== "md") return c.text("Not found\n", 404, noStore())
  if (row.revoked_at || row.expires_at <= now()) {
    if (!row.revoked_at) await revokeShare(id)
    return c.text("Share unavailable\n", 410, goneHeaders())
  }
  const snapshot = readSnapshot(row)
  if (!snapshot) return c.text("Internal server error\n", 500, noStore())
  if (config.trackViews) {
    db.run("UPDATE shares SET last_sync_at = last_sync_at WHERE id = ?", [id])
  }
  const markdown = renderMarkdown(snapshot, {
    id,
    updatedAt: row.updated_at,
    publicBaseUrl: config.publicBaseUrl,
    stats: parseMarkdownStats(row.md_stats) ?? markdownStats(snapshot),
  })
  return c.body(markdown, 200, {
    ...publicApiHeaders(config.edgeCache),
    "content-type": "text/markdown; charset=utf-8",
  })
})

app.get("/s/:id", (c) => {
  const id = c.req.param("id")
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return c.html(notFoundPage(), 404, goneHeaders())
  const row = findById(id)
  if (row && rowKind(row) === "md") return c.html(notFoundPage(), 404, goneHeaders())
  // The shell is generic and safe to cache. The API and WebSocket enforce
  // revocation, so a cached shell can still show the revoked state.
  try {
    return c.html(readViewerHtml(), 200, shellHeaders())
  } catch (error) {
    console.error("viewer index missing", error)
    return c.html(errorPage("Viewer is not built"), 500, noStore())
  }
})

app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) return c.json({ error: "not_found" }, 404, noStore())
  return c.html(notFoundPage(), 404, goneHeaders())
})

app.onError((error, c) => {
  console.error("request failed", {
    path: c.req.path,
    error: error instanceof Error ? error.stack : String(error),
  })
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "internal_error" }, 500, noStore())
  }
  return c.html(errorPage(), 500, noStore())
})

registerLiveRoutes(app)

export { app }

export function startServer() {
  const server = Bun.serve({
    port: config.port,
    fetch: app.fetch,
    websocket: { ...websocket, perMessageDeflate: true },
    idleTimeout: 120,
  })

  void warmViewerAssets()

  let expiryRunning = false
  const expiryTimer = setInterval(() => {
    if (expiryRunning) return
    expiryRunning = true
    void (async () => {
      try {
        const current = now()
        const expired = db
          .query("SELECT id FROM shares WHERE revoked_at IS NULL AND expires_at <= ?")
          .all(current) as { id: string }[]
        for (const row of expired) {
          await revokeShare(row.id)
          console.log("share expired", row.id)
        }
        for (const [id, entry] of revokedIds) {
          if (entry.expiresAt < current - config.tombstoneMs) revokedIds.delete(id)
        }
        for (const [key, at] of usedNonces) {
          if (at < current) usedNonces.delete(key)
        }
        deleteOldTombstones(current - config.tombstoneMs)
        checkpoint()
      } finally {
        expiryRunning = false
      }
    })()
  }, 60_000)
  expiryTimer.unref()

  let purgeRunning = false
  const purgeTimer = setInterval(() => {
    if (purgeRunning) return
    purgeRunning = true
    void processPurgeQueue().finally(() => {
      purgeRunning = false
    })
  }, 10_000)
  purgeTimer.unref()

  const vacuumTimer = setInterval(() => {
    vacuum()
  }, 24 * 3600_000)
  vacuumTimer.unref()

  const shutdown = () => {
    closeAllLive()
    server.stop()
    db.close()
  }
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)

  console.log(
    JSON.stringify({
      level: "info",
      message: "opencode-session-share started",
      port: config.port,
      publicBaseUrl: config.publicBaseUrl,
      ttlDays: config.defaultTtlMs / 86400_000,
      edgeCache: config.edgeCache,
      keys: config.keys.map((key) => key.id),
    }),
  )

  return server
}

if (import.meta.main) startServer()
