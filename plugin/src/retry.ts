/**
 * OpenCode can briefly unregister plugin RPC while a location reloads. Only
 * that specific system error is retried; every other failure is a real result
 * and must surface immediately. The delays match the upstream recommendation,
 * so plugin loads taking a few seconds are covered without hiding errors.
 */
export const RPC_RETRY_DELAYS = [300, 700, 1500, 3000] as const

type RetryOptions = {
  delays?: readonly number[]
  sleep?: (ms: number) => Promise<void>
}

function isRpcUnavailable(error: unknown) {
  if (!error || typeof error !== "object") return false
  const { type, message } = error as { type?: unknown; message?: unknown }
  if (type === "rpc.unavailable") return true
  if (typeof message !== "string") return false
  return message.includes("rpc.unavailable") || /RPC (?:is )?unavailable/i.test(message)
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

export async function retryRpc<T>(
  task: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const delays = options.delays ?? RPC_RETRY_DELAYS
  const sleep = options.sleep ?? defaultSleep

  for (let attempt = 0; ; attempt++) {
    try {
      return await task()
    } catch (error) {
      const delay = delays[attempt]
      if (!isRpcUnavailable(error) || delay === undefined) throw error
      await sleep(delay)
    }
  }
}
