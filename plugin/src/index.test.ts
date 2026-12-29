import { afterEach, describe, expect, test } from "bun:test"
import { gunzipSync } from "node:zlib"
import { generateShareKeyPair } from "./client"
import plugin from "./index"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  rpcHandlers = {}
})

type TestEvent = { type: string; data: unknown }
type TestSnapshot = { snapshot: { session?: { running?: boolean } } }
type RpcHandlers = Record<string, (input: unknown) => Promise<unknown>>
let rpcHandlers: RpcHandlers = {}

function mockFetch(onBody?: (body: Uint8Array) => void) {
  const fetches: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetches.push(String(input))
    const body = init?.body
    if (body instanceof Uint8Array) onBody?.(body)
    return new Response(JSON.stringify({ ok: true, changed: true }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-share-api-version": "3",
      },
    })
  }) as typeof fetch
  return fetches
}

function makeContext(options: {
  shareID: string
  sessionID: string
  events: TestEvent[]
  sessionTime?: Record<string, number>
  extraEntries?: [string, unknown][]
  withDefaultShare?: boolean
}) {
  const pair = generateShareKeyPair()
  const entries = new Map<string, unknown>(
    options.withDefaultShare === false
      ? []
      : [
          [
            `share:/work/a:${options.sessionID}`,
            {
              id: options.shareID,
              url: `https://example.test/s/${options.shareID}`,
              expiresAt: Date.now() + 86_400_000,
              privateKey: pair.privateKey,
              directory: "/work/a",
              endpoint: "https://example.test",
            },
          ],
        ],
  )
  for (const [key, value] of options.extraEntries ?? []) entries.set(key, value)
  const sessionTime = options.sessionTime ?? { created: 1 }

  return {
    options: {
      endpoint: "https://example.test",
      keyId: "test",
      key: "0123456789abcdef0123456789abcdef",
    },
    location: { directory: "/work/a" },
    app: { version: "2.2.6" },
    sessionTime,
    storage: {
      async scan({ prefix }: { prefix: string }) {
        return {
          entries: [...entries]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        }
      },
      async get() {
        return undefined
      },
      async set(key: string, value: unknown) {
        entries.set(key, value)
      },
      async remove(key: string) {
        entries.delete(key)
      },
      async keys() {
        return [...entries.keys()]
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        return {
          id: sessionID,
          title: "Test",
          agent: "build",
          model: { providerID: "test", id: "model" },
          time: sessionTime,
          location: { directory: "/work/a" },
        }
      },
      async context() {
        return [{ id: "u1", type: "user", time: { created: 1 }, text: "hello" }]
      },
    },
    rpc: {
      async register(_definition: unknown, handlers: RpcHandlers) {
        rpcHandlers = handlers
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        return (async function* () {
          while (!signal.aborted) {
            const event = options.events.shift()
            if (event) yield event
            else await sleep(10)
          }
        })()
      },
    },
  }
}

describe("session-share plugin", () => {
  test("does not sync without a relevant event", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const ctx = makeContext({ shareID: "share_1", sessionID: "ses_1", events })
    const fetches = mockFetch()

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(150)
      expect(fetches).toHaveLength(0)

      events.push({ type: "session.text.delta", data: { sessionID: "ses_1" } })
      await sleep(1200)
      expect(fetches).toHaveLength(0)

      events.push({ type: "session.text.ended", data: { sessionID: "ses_1" } })
      await sleep(1200)
      expect(fetches).toHaveLength(1)
      expect(fetches[0]).toContain("/api/shares/share_1/sync")
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("tracks execution lifecycle as the running state", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const snapshots: TestSnapshot[] = []
    const ctx = makeContext({
      shareID: "share_2",
      sessionID: "ses_2",
      events,
      sessionTime: { created: 1, busy: 200, idle: 100 },
    })
    mockFetch((body) => {
      snapshots.push(JSON.parse(gunzipSync(body).toString()))
    })

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(300)

      // Startup hydration restores a turn that began before the plugin loaded.
      expect(snapshots.at(-1)?.snapshot.session?.running).toBe(true)

      events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_2" } })
      await sleep(300)
      expect(snapshots.at(-1)?.snapshot.session?.running).toBe(false)

      events.push({ type: "session.execution.started", data: { sessionID: "ses_2" } })
      await sleep(300)
      expect(snapshots.at(-1)?.snapshot.session?.running).toBe(true)
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("persisted idle overrides a stale in-memory busy flag", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const snapshots: TestSnapshot[] = []
    const ctx = makeContext({
      shareID: "share_4",
      sessionID: "ses_4",
      events,
      sessionTime: { created: 1, busy: 200, idle: 100 },
    })
    mockFetch((body) => {
      snapshots.push(JSON.parse(gunzipSync(body).toString()))
    })

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(300)
      expect(snapshots.at(-1)?.snapshot.session?.running).toBe(true)

      // The persisted projector has gone idle, but the event that would clear
      // the in-memory flag was missed.
      ctx.sessionTime.idle = 300
      events.push({ type: "session.text.ended", data: { sessionID: "ses_4" } })
      await sleep(1200)

      expect(snapshots.at(-1)?.snapshot.session?.running).toBe(false)
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("hydrating an idle share corrects a prior running snapshot", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const snapshots: TestSnapshot[] = []
    const ctx = makeContext({
      shareID: "share_5",
      sessionID: "ses_5",
      events,
      sessionTime: { created: 1, busy: 100, idle: 200 },
    })
    mockFetch((body) => {
      snapshots.push(JSON.parse(gunzipSync(body).toString()))
    })

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(300)
      expect(snapshots.length).toBeGreaterThan(0)
      expect(snapshots.at(-1)?.snapshot.session?.running).toBe(false)
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("migrates legacy storage keys to endpoint-scoped keys", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const ctx = makeContext({
      shareID: "share_6",
      sessionID: "ses_6",
      events,
      sessionTime: { created: 1, busy: 100, idle: 200 },
    })
    mockFetch()

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(300)
      const keys = await (ctx as any).storage.keys()
      expect(keys).toContain("share:https://example.test|/work/a|ses_6")
      expect(keys).not.toContain("share:/work/a:ses_6")
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("loads and syncs web and Markdown shares for the same session independently", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const pair = generateShareKeyPair()
    const webKey = "share:https://example.test|/work/a|ses_kind"
    const mdKey = "share:https://example.test|/work/a|ses_kind|md"
    const ctx = makeContext({
      shareID: "unused",
      sessionID: "ses_kind",
      events,
      withDefaultShare: false,
      extraEntries: [
        [
          webKey,
          {
            id: "share_web",
            url: "https://example.test/s/share_web",
            expiresAt: Date.now() + 86_400_000,
            privateKey: pair.privateKey,
            directory: "/work/a",
            endpoint: "https://example.test",
          },
        ],
        [
          mdKey,
          {
            id: "share_md",
            url: "https://example.test/s/share_md.md",
            expiresAt: Date.now() + 86_400_000,
            privateKey: pair.privateKey,
            directory: "/work/a",
            endpoint: "https://example.test",
            kind: "md",
          },
        ],
      ],
    })
    const fetches = mockFetch()

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(150)
      events.push({ type: "session.text.ended", data: { sessionID: "ses_kind" } })
      await sleep(1400)
      expect(fetches.filter((url) => url.includes("/api/shares/share_web/sync"))).toHaveLength(1)
      expect(fetches.filter((url) => url.includes("/api/shares/share_md/sync"))).toHaveLength(1)
      const keys = await (ctx as any).storage.keys()
      expect(keys).toContain(webKey)
      expect(keys).toContain(mdKey)
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("share RPC sends kind=md and stores the Markdown share separately", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const ctx = makeContext({
      shareID: "unused",
      sessionID: "ses_md_create",
      events,
      withDefaultShare: false,
    })
    const requests: { url: string; method: string; body?: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      let bodyText: string | undefined
      if (init?.body instanceof Uint8Array) {
        bodyText = gunzipSync(init.body).toString("utf8")
      }
      requests.push({ url, method, body: bodyText })
      const headers = {
        "content-type": "application/json",
        "x-share-api-version": "3",
        "x-share-capabilities": "markdown",
      }
      if (method === "GET") {
        return new Response(JSON.stringify({ share: null }), { status: 200, headers })
      }
      if (url.endsWith("/api/shares")) {
        return new Response(
          JSON.stringify({
            id: "share_md_new",
            url: "https://example.test/s/share_md_new.md",
            updated: false,
            expiresAt: Date.now() + 86_400_000,
          }),
          { status: 200, headers },
        )
      }
      return new Response(JSON.stringify({ ok: true, changed: true }), { status: 200, headers })
    }) as typeof fetch

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      const prepared = await rpcHandlers.prepareShare({
        sessionID: "ses_md_create",
        kind: "md",
      })
      expect(prepared).toEqual({ consentRequired: true, share: null })

      const created = await rpcHandlers.share({
        sessionID: "ses_md_create",
        kind: "md",
        consent: true,
      })
      expect(created).toMatchObject({
        id: "share_md_new",
        url: "https://example.test/s/share_md_new.md",
      })
      const createRequest = requests.find((request) => request.url.endsWith("/api/shares"))
      expect(createRequest?.body).toBeDefined()
      expect(JSON.parse(createRequest!.body!).kind).toBe("md")
      const keys = await (ctx as any).storage.keys()
      expect(keys).toContain("share:https://example.test|/work/a|ses_md_create|md")
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("unshare RPC with kind=md revokes and removes only the Markdown share", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const pair = generateShareKeyPair()
    const webKey = "share:https://example.test|/work/a|ses_md_unshare"
    const mdKey = "share:https://example.test|/work/a|ses_md_unshare|md"
    const ctx = makeContext({
      shareID: "unused",
      sessionID: "ses_md_unshare",
      events,
      withDefaultShare: false,
      extraEntries: [
        [
          webKey,
          {
            id: "share_web_keep",
            url: "https://example.test/s/share_web_keep",
            expiresAt: Date.now() + 86_400_000,
            privateKey: pair.privateKey,
            directory: "/work/a",
            endpoint: "https://example.test",
          },
        ],
        [
          mdKey,
          {
            id: "share_md_drop",
            url: "https://example.test/s/share_md_drop.md",
            expiresAt: Date.now() + 86_400_000,
            privateKey: pair.privateKey,
            directory: "/work/a",
            endpoint: "https://example.test",
            kind: "md",
          },
        ],
      ],
    })
    const requests: { url: string; method: string; body?: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      requests.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined })
      const headers = {
        "content-type": "application/json",
        "x-share-api-version": "3",
        "x-share-capabilities": "markdown",
      }
      if (method === "GET") {
        return new Response(
          JSON.stringify({
            share: {
              id: "share_md_drop",
              url: "https://example.test/s/share_md_drop.md",
              expiresAt: Date.now() + 86_400_000,
              updatedAt: Date.now(),
            },
          }),
          { status: 200, headers },
        )
      }
      return new Response(JSON.stringify({ revoked: true }), { status: 200, headers })
    }) as typeof fetch

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      const result = await rpcHandlers.unshare({
        sessionID: "ses_md_unshare",
        kind: "md",
      })
      expect(result).toEqual({ revoked: true })
      const revoke = requests.find((request) => request.url.endsWith("/api/shares/revoke"))
      expect(revoke?.body).toBe(JSON.stringify({ sessionID: "ses_md_unshare", kind: "md" }))
      const keys = await (ctx as any).storage.keys()
      expect(keys).toContain(webKey)
      expect(keys).not.toContain(mdKey)
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })

  test("syncs after a staged revert event", async () => {
    originalFetch = globalThis.fetch
    const events: TestEvent[] = []
    const ctx = makeContext({ shareID: "share_3", sessionID: "ses_3", events })
    const fetches = mockFetch()

    const cleanup = (await plugin.setup(ctx as any)) as () => Promise<void>
    try {
      await sleep(150)
      events.push({
        type: "session.revert.staged",
        data: { sessionID: "ses_3", revert: { messageID: "u1" } },
      })
      await sleep(1200)
      expect(fetches.some((url) => url.includes("/api/shares/share_3/sync"))).toBe(true)
    } finally {
      await cleanup()
      globalThis.fetch = originalFetch
    }
  })
})
