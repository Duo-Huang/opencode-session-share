import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

const tempDir = mkdtempSync(join(tmpdir(), "opencode-share-api-"))
process.env.SHARE_KEYS = "test:0123456789abcdef0123456789abcdef"
process.env.SHARE_SESSION_SALT = "0123456789abcdef0123456789abcdef"
process.env.SHARE_PUBLIC_BASE_URL = "https://share.example.test"
process.env.SHARE_DB_PATH = join(tempDir, "shares.db")
process.env.SHARE_PURGE_DISABLED = "true"

const { app } = await import("./index")
const { db } = await import("./db")
const { sha256Hex } = await import("./signature")

const originalFetch = globalThis.fetch
const SECRET = "0123456789abcdef0123456789abcdef"

const authHeaders = {
  authorization: `Bearer ${SECRET}`,
  "x-share-key-id": "test",
  "content-type": "application/json",
}

function snapshot(sessionID: string, title = "Markdown test") {
  return {
    v: 1 as const,
    title,
    createdAt: 1_700_000_000_000,
    source: { app: "opencode" as const, version: "2.6.4" },
    session: { id: sessionID, agent: "build" },
    messages: [
      { role: "user" as const, time: 1, text: "Original question" },
      {
        role: "assistant" as const,
        time: 2,
        completed: 3,
        content: [
          { type: "reasoning" as const, text: "SECRET_THINKING", durationMs: 1200 },
          { type: "text" as const, text: "Original answer" },
          {
            type: "tool" as const,
            name: "bash",
            status: "completed" as const,
            input: { command: "bun test" },
            output: "SECRET_TOOL_OUTPUT",
            durationMs: 1500,
          },
        ],
      },
      {
        role: "shell" as const,
        time: 4,
        command: "git status",
        output: "SECRET_SHELL_OUTPUT",
        exit: 0,
        status: "exited" as const,
      },
    ],
  }
}

async function createShare(sessionID: string, kind?: "web" | "md", title?: string) {
  const pair = generateKeyPairSync("ed25519")
  const publicKey = pair.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url")
  const response = await app.request("/api/shares", {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      snapshot: snapshot(sessionID, title),
      publicKey,
      ...(kind ? { kind } : {}),
    }),
  })
  const body = (await response.json()) as {
    id: string
    url: string
    updated: boolean
    version: number
    expiresAt: number
  }
  const privateKey = pair.privateKey
    .export({ format: "der", type: "pkcs8" })
    .toString("base64url")
  return { response, body, privateKey }
}

function signedSync(id: string, privateKey: string, body: unknown) {
  const json = JSON.stringify(body)
  const path = `/api/shares/${id}/sync`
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
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-share-timestamp": timestamp,
      "x-share-nonce": nonce,
      "x-share-signature": signature,
    },
    body: json,
  })
}

beforeAll(() => {
  globalThis.fetch = (async () =>
    new Response("ok", { status: 200 })) as unknown as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
  db.close()
  rmSync(tempDir, { recursive: true, force: true })
})

describe("Markdown shares API", () => {
  test("creates separate web and md shares with isolated content and routes", async () => {
    const sessionID = "ses_md_web_1"
    const md = await createShare(sessionID, "md")
    // Omitting kind keeps the pre-Markdown plugin behavior: default to web.
    const web = await createShare(sessionID)

    expect(md.response.status).toBe(200)
    expect(web.response.status).toBe(200)
    expect(md.response.headers.get("x-share-capabilities")).toContain("markdown")
    expect(md.body.id).not.toBe(web.body.id)
    expect(md.body.url).toBe(`https://share.example.test/s/${md.body.id}.md`)
    expect(web.body.url).toBe(`https://share.example.test/s/${web.body.id}`)

    // Both kinds can be active for the same session and are looked up separately.
    const byMd = await app.request(`/api/shares/by-session/${sessionID}?kind=md`, {
      headers: authHeaders,
    })
    expect(((await byMd.json()) as { share: { id: string } }).share.id).toBe(md.body.id)
    const byWeb = await app.request(`/api/shares/by-session/${sessionID}`, {
      headers: authHeaders,
    })
    expect(((await byWeb.json()) as { share: { id: string } }).share.id).toBe(web.body.id)

    const markdownResponse = await app.request(md.body.url.replace("https://share.example.test", ""))
    expect(markdownResponse.status).toBe(200)
    expect(markdownResponse.headers.get("content-type")).toContain("text/markdown")
    expect(markdownResponse.headers.get("cache-control")).toContain("no-store")
    const markdown = await markdownResponse.text()
    expect(markdown).toContain("# Markdown test")
    expect(markdown).toContain("> Stats: 3 turns · 3 messages · 1 tools")
    expect(markdown).toContain("Original question")
    expect(markdown).toContain("Original answer")
    expect(markdown).toContain("Thinking, tool calls, and shell output are omitted")
    expect(markdown).not.toContain("- `bash`")
    expect(markdown).not.toContain("bun test")
    expect(markdown).not.toContain("git status")
    expect(markdown).not.toContain("## Shell")
    expect(markdown).not.toContain("SECRET_THINKING")
    expect(markdown).not.toContain("SECRET_TOOL_OUTPUT")
    expect(markdown).not.toContain("SECRET_SHELL_OUTPUT")

    // The web share still uses the viewer API and keeps on-demand details.
    const webResponse = await app.request(`/api/public/shares/${web.body.id}`)
    expect(webResponse.status).toBe(200)
    const webPayload = (await webResponse.json()) as {
      title: string
      messages: unknown[]
    }
    expect(webPayload.title).toBe("Markdown test")
    expect(JSON.stringify(webPayload)).not.toContain("SECRET_TOOL_OUTPUT")
    const webParts = await app.request(`/api/public/shares/${web.body.id}/parts/1/2`)
    expect(webParts.status).toBe(200)
    expect(await webParts.text()).toContain("SECRET_TOOL_OUTPUT")
    const webReasoning = await app.request(`/api/public/shares/${web.body.id}/parts/1/0`)
    expect(await webReasoning.text()).toContain("SECRET_THINKING")

    // Kinds cannot be accessed through each other's public routes.
    expect((await app.request(`/api/public/shares/${md.body.id}`)).status).toBe(404)
    expect((await app.request(`/api/public/shares/${md.body.id}/status`)).status).toBe(404)
    expect((await app.request(`/api/public/shares/${md.body.id}/messages`)).status).toBe(404)
    expect((await app.request(`/api/public/shares/${md.body.id}/search?q=Original`)).status).toBe(404)
    expect((await app.request(`/api/public/shares/${md.body.id}/parts/1/0`)).status).toBe(404)
    expect((await app.request(`/s/${md.body.id}`)).status).toBe(404)
    expect((await app.request(`/s/${web.body.id}.md`)).status).toBe(404)

    // Markdown shares store only rendered content plus displayed header counts.
    const stored = db.query("SELECT payload, payload_encoding, md_stats FROM shares WHERE id = ?").get(md.body.id) as {
      payload: Uint8Array
      payload_encoding: string
      md_stats: string | null
    }
    const storedText = gunzipSync(stored.payload).toString("utf8")
    expect(storedText).not.toContain("SECRET_THINKING")
    expect(storedText).not.toContain("SECRET_TOOL_OUTPUT")
    expect(storedText).not.toContain("SECRET_SHELL_OUTPUT")
    expect(storedText).not.toContain("bun test")
    expect(storedText).not.toContain("git status")
    expect(storedText).not.toContain('"tool"')
    expect(storedText).not.toContain('"shell"')
    expect(storedText).not.toContain('"reasoning"')
    const storedSnapshot = JSON.parse(storedText) as { messages: unknown[] }
    expect(storedSnapshot.messages).toHaveLength(2)
    expect(JSON.parse(stored.md_stats!)).toEqual({ turns: 3, messages: 3, tools: 1 })

    // Revoking only md leaves the web share alive.
    const revokeMd = await app.request("/api/shares/revoke", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionID, kind: "md" }),
    })
    expect(revokeMd.status).toBe(200)
    expect(await revokeMd.json()).toMatchObject({ revoked: true })
    const goneMd = await app.request(`/s/${md.body.id}.md`)
    expect(goneMd.status).toBe(410)
    expect((await app.request(`/api/public/shares/${web.body.id}`)).status).toBe(200)

    // No-arg revoke clears the remaining web share.
    const revokeAll = await app.request("/api/shares/revoke", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionID }),
    })
    expect(revokeAll.status).toBe(200)
    expect(await revokeAll.json()).toMatchObject({ revoked: true })
    expect((await app.request(`/api/public/shares/${web.body.id}`)).status).toBe(410)
    expect((await app.request(`/s/${web.body.id}.md`)).status).toBe(404)
  })

  test("syncs an md share through the same signed path and keeps it clean", async () => {
    const sessionID = "ses_md_sync_1"
    const md = await createShare(sessionID, "md", "Before sync")
    const web = await createShare(sessionID, "web", "Before sync")

    const updated = snapshot(sessionID, "After sync") as any
    updated.messages[0].text = "Updated question"
    updated.messages[1].content[1] = { type: "text", text: "Updated answer" }
    updated.messages[1].content[0] = {
      type: "reasoning",
      text: "NEW_SECRET_THINKING",
      durationMs: 500,
    }
    updated.messages[1].content[2] = {
      type: "tool",
      name: "read",
      status: "completed",
      input: { filePath: "/repo/file.ts" },
      output: "NEW_SECRET_OUTPUT",
    }

    const sync = await signedSync(md.body.id, md.privateKey, { snapshot: updated })
    expect(sync.status).toBe(200)
    expect(await sync.json()).toEqual({ ok: true, changed: true })

    const mdText = await (await app.request(`/s/${md.body.id}.md`)).text()
    expect(mdText).toContain("# After sync")
    expect(mdText).toContain("> Stats: 3 turns · 3 messages · 1 tools")
    expect(mdText).toContain("Updated question")
    expect(mdText).toContain("Updated answer")
    expect(mdText).not.toContain("- `read`")
    expect(mdText).not.toContain("/repo/file.ts")
    expect(mdText).not.toContain("NEW_SECRET_THINKING")
    expect(mdText).not.toContain("NEW_SECRET_OUTPUT")

    // A tool-only change keeps the transcript bytes identical but updates the
    // displayed header counts through the stored md_stats metadata.
    const withExtraTool = JSON.parse(JSON.stringify(updated))
    withExtraTool.messages[1].content.push({
      type: "tool",
      name: "shell",
      status: "completed",
      input: { command: "npm test" },
      output: "NEW_SECRET_OUTPUT_2",
    })
    const statsSync = await signedSync(md.body.id, md.privateKey, { snapshot: withExtraTool })
    expect(statsSync.status).toBe(200)
    expect(await statsSync.json()).toEqual({ ok: true, changed: true })
    const statsText = await (await app.request(`/s/${md.body.id}.md`)).text()
    expect(statsText).toContain("> Stats: 3 turns · 3 messages · 2 tools")
    expect(statsText).not.toContain("npm test")
    const statsRow = db.query("SELECT md_stats FROM shares WHERE id = ?").get(md.body.id) as {
      md_stats: string | null
    }
    expect(JSON.parse(statsRow.md_stats!)).toEqual({ turns: 3, messages: 3, tools: 2 })
    const unchanged = await signedSync(md.body.id, md.privateKey, { snapshot: withExtraTool })
    expect(await unchanged.json()).toEqual({ ok: true, changed: false })

    const webPayload = await (await app.request(`/api/public/shares/${web.body.id}`)).json()
    expect(JSON.stringify(webPayload)).not.toContain("Updated answer")
    expect(webPayload).toMatchObject({ title: "Before sync" })
  })

  test("expires md shares through the shared expiry path and rejects invalid kinds", async () => {
    const sessionID = "ses_md_expire_1"
    const md = await createShare(sessionID, "md")
    db.run("UPDATE shares SET expires_at = ? WHERE id = ?", [Date.now() - 1000, md.body.id])

    const response = await app.request(`/s/${md.body.id}.md`)
    expect(response.status).toBe(410)
    const row = db.query("SELECT payload, revoked_at, md_stats FROM shares WHERE id = ?").get(md.body.id) as {
      payload: Uint8Array | null
      revoked_at: number | null
      md_stats: string | null
    }
    expect(row.payload).toBeNull()
    expect(row.revoked_at).not.toBeNull()
    expect(row.md_stats).toBeNull()

    const badCreate = await app.request("/api/shares", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        snapshot: snapshot("ses_bad_kind"),
        publicKey: generateKeyPairSync("ed25519")
          .publicKey.export({ format: "der", type: "spki" })
          .toString("base64url"),
        kind: "pdf",
      }),
    })
    expect(badCreate.status).toBe(400)
    expect(await badCreate.json()).toEqual({ error: "invalid_kind" })

    const badRevoke = await app.request("/api/shares/revoke", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sessionID, kind: "pdf" }),
    })
    expect(badRevoke.status).toBe(400)
    expect(await badRevoke.json()).toEqual({ error: "invalid_kind" })

    const badLookup = await app.request(`/api/shares/by-session/${sessionID}?kind=pdf`, {
      headers: authHeaders,
    })
    expect(badLookup.status).toBe(400)
  })
})
