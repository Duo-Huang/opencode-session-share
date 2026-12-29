import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto"
import { gzipSync } from "node:zlib"
import type { ShareKind, ShareSnapshot } from "./types"

export type PluginOptions = {
  endpoint?: string
  keyId?: string
  key?: string
  /**
   * Initial /share upload budget in bytes. The full snapshot is synced
   * immediately afterwards. Defaults to 512KB; raise on fast/LAN links.
   */
  uploadBudget?: number
}

export type ShareMeta = {
  id: string
  url: string
  expiresAt: number
  updatedAt?: number
}

export type CreateResult = ShareMeta & {
  updated: boolean
}

export type ShareKeyPair = {
  publicKey: string
  privateKey: string
}

/** Keep this in sync with the service's SHARE_API_VERSION. */
export const SHARE_API_VERSION = "3"
const REQUEST_TIMEOUT_MS = 120_000
const USER_AGENT = "opencode-session-share-plugin"

function env(name: string) {
  return (globalThis as any).process?.env?.[name] as string | undefined
}

export function endpoint(options: PluginOptions = {}) {
  const raw = (options.endpoint ?? env("OPENCODE_SHARE_ENDPOINT") ?? "").trim()
  if (!raw) {
    throw new Error(
      "session-share: missing endpoint. Set the plugin endpoint option or OPENCODE_SHARE_ENDPOINT.",
    )
  }

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`session-share: invalid endpoint: ${raw}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("session-share: endpoint must use http:// or https://")
  }
  return url.toString().replace(/\/+$/, "")
}

export function credentials(options: PluginOptions = {}) {
  const keyId = String(options.keyId ?? env("OPENCODE_SHARE_KEY_ID") ?? "")
  const key = String(options.key ?? env("OPENCODE_SHARE_KEY") ?? "")
  return { keyId, key }
}

export function generateShareKeyPair(): ShareKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return {
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  }
}

function sha256Hex(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

function gzipJson(value: unknown) {
  return gzipSync(Buffer.from(JSON.stringify(value)))
}

async function request(
  path: string,
  init: RequestInit = {},
  options: PluginOptions = {},
  authenticated = true,
) {
  const { keyId, key } = credentials(options)
  if (authenticated && !key) {
    throw new Error(
      "session-share: missing key. Set the plugin key option or OPENCODE_SHARE_KEY.",
    )
  }

  const response = await fetch(`${endpoint(options)}${path}`, {
    ...init,
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      ...(authenticated
        ? {
            authorization: `Bearer ${key}`,
            ...(keyId ? { "x-share-key-id": keyId } : {}),
          }
        : {}),
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  const apiVersion = response.headers.get("x-share-api-version")
  if (apiVersion && apiVersion !== SHARE_API_VERSION) {
    throw new Error(
      `session-share: service API version ${apiVersion} is not supported (expected ${SHARE_API_VERSION}).`,
    )
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "")
    const error = new Error(`HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`)
    ;(error as Error & { status?: number }).status = response.status
    throw error
  }
  return response
}

function capabilities(response: Response) {
  return new Set(
    (response.headers.get("x-share-capabilities") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  )
}

function requireCapability(response: Response, capability: string) {
  if (!capabilities(response).has(capability)) {
    throw new Error(`session-share: service does not support ${capability} shares`)
  }
}

export async function prepareShare(
  sessionID: string,
  options: PluginOptions = {},
  kind: ShareKind = "web",
): Promise<ShareMeta | null> {
  const query = kind === "md" ? "?kind=md" : ""
  const response = await request(
    `/api/shares/by-session/${encodeURIComponent(sessionID)}${query}`,
    {},
    options,
  )
  if (kind === "md") requireCapability(response, "markdown")
  const data = (await response.json()) as { share: ShareMeta | null }
  return data.share
}

export async function createShare(
  snapshot: ShareSnapshot,
  publicKey: string,
  options: PluginOptions = {},
  kind: ShareKind = "web",
): Promise<CreateResult> {
  const response = await request(
    "/api/shares",
    {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: gzipJson({ snapshot, publicKey, ...(kind === "md" ? { kind } : {}) }),
    },
    options,
  )
  if (kind === "md") requireCapability(response, "markdown")
  const result = (await response.json()) as CreateResult
  if (kind === "md" && !result.url.endsWith(".md")) {
    throw new Error("session-share: service returned a non-Markdown share URL")
  }
  return result
}

export async function syncShare(
  id: string,
  privateKey: string,
  snapshot: ShareSnapshot,
  options: PluginOptions = {},
) {
  const path = `/api/shares/${encodeURIComponent(id)}/sync`
  const json = JSON.stringify({ snapshot })
  const body = gzipSync(Buffer.from(json))
  const timestamp = String(Date.now())
  const nonce = randomBytes(16).toString("base64url")
  const bodyHash = sha256Hex(json)
  const message = `POST\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  })
  const signature = sign(null, Buffer.from(message), key).toString("base64url")

  const response = await request(
    path,
    {
      method: "POST",
      headers: {
        "content-encoding": "gzip",
        "x-share-timestamp": timestamp,
        "x-share-nonce": nonce,
        "x-share-signature": signature,
      },
      body,
    },
    options,
    false,
  )
  return (await response.json()) as { ok: boolean; changed: boolean }
}

export async function revokeBySession(
  sessionID: string,
  options: PluginOptions = {},
  kind?: ShareKind,
) {
  // Older services ignore `kind` and would revoke the web share instead.
  // Check capability first so an md-only request cannot affect a web share.
  if (kind === "md") await prepareShare(sessionID, options, "md")
  const response = await request(
    "/api/shares/revoke",
    {
      method: "POST",
      body: JSON.stringify({ sessionID, ...(kind ? { kind } : {}) }),
    },
    options,
  )
  return (await response.json()) as { revoked: boolean; cachePurge?: string }
}

export async function revokeById(id: string, options: PluginOptions = {}) {
  const response = await request(
    `/api/shares/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    options,
  )
  return (await response.json()) as { revoked: boolean; cachePurge?: string }
}
