import { describe, expect, test } from "bun:test"
import { RPC_RETRY_DELAYS, retryRpc } from "./retry"

const noSleep = async () => {}

function lastError(error: unknown) {
  return error
}

describe("retryRpc", () => {
  test("returns the first result without sleeping", async () => {
    const sleeps: number[] = []
    let calls = 0
    const value = await retryRpc(
      async () => {
        calls++
        return "ok"
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      },
    )

    expect(value).toBe("ok")
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
  })

  test("retries rpc.unavailable with the requested backoff", async () => {
    const sleeps: number[] = []
    let calls = 0
    const value = await retryRpc(
      async () => {
        calls++
        if (calls < 3) {
          throw { type: "rpc.unavailable", message: "RPC is unavailable" }
        }
        return "ok"
      },
      {
        delays: [300, 700, 1500, 3000],
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      },
    )

    expect(value).toBe("ok")
    expect(calls).toBe(3)
    expect(sleeps).toEqual([300, 700])
  })

  test("surfaces the last rpc.unavailable after the delays are exhausted", async () => {
    let calls = 0
    const error = await retryRpc(
      async () => {
        calls++
        throw { type: "rpc.unavailable", message: `unavailable ${calls}` }
      },
      { delays: [10, 20], sleep: noSleep },
    ).catch(lastError)

    expect(error).toMatchObject({ type: "rpc.unavailable", message: "unavailable 3" })
    expect(calls).toBe(3)
  })

  test("does not retry other RPC errors", async () => {
    const sleeps: number[] = []
    let calls = 0
    const error = await retryRpc(
      async () => {
        calls++
        throw { type: "rpc.method_not_found", message: "not found" }
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      },
    ).catch(lastError)

    expect(error).toMatchObject({ type: "rpc.method_not_found", message: "not found" })
    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
  })

  test("recognizes an unavailable error by message", async () => {
    let calls = 0
    const value = await retryRpc(
      async () => {
        calls++
        if (calls === 1) throw new Error("RPC is unavailable")
        return "ok"
      },
      { delays: [1], sleep: noSleep },
    )

    expect(value).toBe("ok")
    expect(calls).toBe(2)
  })

  test("uses the upstream backoff by default", () => {
    expect(RPC_RETRY_DELAYS).toEqual([300, 700, 1500, 3000])
  })
})
