import { beforeEach, describe, expect, mock, test } from "bun:test"

type Command = {
  id: string
  title?: string
  description?: string
  slash?: { name: string; arguments?: boolean }
  run: (input?: string) => Promise<void> | void
}

let commands: Command[] = []
let toasts: { message: string; variant?: string }[] = []
let confirmCalls: {
  title: string
  message: string
  label?: { confirm?: string; cancel?: string }
}[] = []
let rpcCalls: { method: string; input: unknown; options: unknown }[] = []
let sessionDirectory: string | undefined = "/work/session"
let currentLocationDirectory: string | undefined = "/work/current"

mock.module("@opencode/plugin/tui", () => ({
  Plugin: {
    define: (definition: unknown) => definition,
  },
}))

const { default: plugin } = await import("./tui")

const context = {
  keymap: {
    layer(factory: () => { commands: Command[] }) {
      commands = factory().commands
    },
  },
  ui: {
    router: { current: () => ({ type: "session", sessionID: "ses_test" }) },
    toast: {
      show(options: { message: string; variant?: string }) {
        toasts.push(options)
      },
    },
    dialog: {
      async confirm(options: {
        title: string
        message: string
        label?: { confirm?: string; cancel?: string }
      }) {
        confirmCalls.push(options)
        return true
      },
    },
  },
  location: {
    get directory() {
      return currentLocationDirectory
    },
  },
  data: {
    session: {
      get(sessionID: string) {
        return sessionDirectory === undefined
          ? { id: sessionID }
          : { id: sessionID, location: { directory: sessionDirectory } }
      },
    },
  },
  client: {
    rpc() {
      return {
        async prepareShare(input: unknown, options?: unknown) {
          rpcCalls.push({ method: "prepareShare", input, options })
          return { consentRequired: true, share: null }
        },
        async share(input: unknown, options?: unknown) {
          rpcCalls.push({ method: "share", input, options })
          return { id: "share_1", url: "https://example.test/s/share_1", expiresAt: Date.now() + 1000 }
        },
        async unshare(input: unknown, options?: unknown) {
          rpcCalls.push({ method: "unshare", input, options })
          return { revoked: true }
        },
      }
    },
  },
  renderer: {
    copyToClipboardOSC52() {
      return true
    },
  },
}

beforeEach(() => {
  commands = []
  toasts = []
  confirmCalls = []
  rpcCalls = []
  sessionDirectory = "/work/session"
  currentLocationDirectory = "/work/current"
})

describe("TUI share commands", () => {
  test("confirms the public link, copies the URL and toasts", async () => {
    ;(plugin as any).setup(context)
    const share = commands.find((command) => command.id === "opencode-session-share.share")
    expect(share?.slash).toEqual({ name: "share" })
    expect(share?.title).toBe("Share session via public link")
    expect(share?.description).toBe(
      "Create or reuse a link anyone on the internet can open",
    )
    await share!.run()

    expect(rpcCalls.map((call) => [call.method, call.options])).toEqual([
      ["prepareShare", { location: { directory: "/work/session" } }],
      ["share", { location: { directory: "/work/session" } }],
    ])
    expect(confirmCalls).toEqual([
      {
        title: "Share session publicly?",
        message:
          "Anyone on the internet with the link can view this session, including tool output and shell commands.",
        label: { confirm: "Share publicly", cancel: "Cancel" },
      },
    ])
    expect(toasts).toEqual([
      { message: "Share URL copied to clipboard!", variant: "success" },
    ])
  })

  test("falls back to the current location when session location is unavailable", async () => {
    sessionDirectory = undefined
    currentLocationDirectory = "/work/current"

    ;(plugin as any).setup(context)
    const share = commands.find((command) => command.id === "opencode-session-share.share")
    await share!.run()

    expect(rpcCalls.map((call) => call.options)).toEqual([
      { location: { directory: "/work/current" } },
      { location: { directory: "/work/current" } },
    ])
  })

  test("retries /share after a transient rpc.unavailable", async () => {
    const originalRpc = context.client.rpc
    let preparations = 0
    const optionsSeen: unknown[] = []
    ;(context.client as any).rpc = () => ({
      async prepareShare(_input: unknown, options?: unknown) {
        preparations++
        optionsSeen.push(options)
        if (preparations === 1) {
          throw { type: "rpc.unavailable", message: "RPC is unavailable" }
        }
        return {
          consentRequired: false,
          share: {
            id: "share_1",
            url: "https://example.test/s/share_1",
            expiresAt: Date.now() + 1000,
          },
        }
      },
      async share() {
        throw new Error("share should not be called")
      },
      async unshare() {
        throw new Error("unshare should not be called")
      },
    })

    try {
      ;(plugin as any).setup(context)
      const share = commands.find((command) => command.id === "opencode-session-share.share")
      await share!.run()

      expect(preparations).toBe(2)
      expect(optionsSeen).toEqual([
        { location: { directory: "/work/session" } },
        { location: { directory: "/work/session" } },
      ])
      expect(toasts).toEqual([
        { message: "Share URL copied to clipboard!", variant: "success" },
      ])
    } finally {
      ;(context.client as any).rpc = originalRpc
    }
  })

  test("retries /unshare after a transient rpc.unavailable", async () => {
    const originalRpc = context.client.rpc
    let unshares = 0
    const optionsSeen: unknown[] = []
    ;(context.client as any).rpc = () => ({
      async prepareShare() {
        throw new Error("prepareShare should not be called")
      },
      async share() {
        throw new Error("share should not be called")
      },
      async unshare(_input: unknown, options?: unknown) {
        unshares++
        optionsSeen.push(options)
        if (unshares === 1) {
          throw { type: "rpc.unavailable", message: "RPC is unavailable" }
        }
        return { revoked: true }
      },
    })

    try {
      ;(plugin as any).setup(context)
      const unshare = commands.find(
        (command) => command.id === "opencode-session-share.unshare",
      )
      await unshare!.run()

      expect(unshares).toBe(2)
      expect(optionsSeen).toEqual([
        { location: { directory: "/work/session" } },
        { location: { directory: "/work/session" } },
      ])
      expect(toasts).toEqual([
        { message: "Session unshared successfully", variant: "success" },
      ])
    } finally {
      ;(context.client as any).rpc = originalRpc
    }
  })

  test("unshares with the success toast", async () => {
    ;(plugin as any).setup(context)
    const unshare = commands.find((command) => command.id === "opencode-session-share.unshare")
    expect(unshare?.slash).toEqual({ name: "unshare" })
    expect(unshare?.title).toBe("Revoke public share link")
    expect(unshare?.description).toBe("Revoke the public link and stop syncing this session")
    await unshare!.run()
    expect(rpcCalls.map((call) => [call.method, call.options])).toEqual([
      ["unshare", { location: { directory: "/work/session" } }],
    ])
    expect(toasts).toEqual([
      { message: "Session unshared successfully", variant: "success" },
    ])
  })
})
