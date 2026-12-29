import type { ShareKind } from "./types"

export const SHARE_PREFIX = "share:"

export type ShareKey = {
  /** Missing on legacy keys created before endpoint-scoped storage. */
  endpoint?: string
  directory: string
  sessionID: string
  kind: ShareKind
}

export function normalizeEndpoint(endpoint: string) {
  return endpoint.replace(/\/+$/, "")
}

/** Recover the configured service base from a public share URL. */
export function endpointFromShareUrl(url: string) {
  try {
    const parsed = new URL(url)
    const marker = parsed.pathname.lastIndexOf("/s/")
    const basePath = marker >= 0 ? parsed.pathname.slice(0, marker) : ""
    return normalizeEndpoint(`${parsed.origin}${basePath}`)
  } catch {
    return undefined
  }
}

export function shareKey(
  endpoint: string,
  directory: string,
  sessionID: string,
  kind: ShareKind = "web",
) {
  const normalized = normalizeEndpoint(endpoint)
  const base = !normalized
    ? `${SHARE_PREFIX}${directory}:${sessionID}`
    : `${SHARE_PREFIX}${normalized}|${directory}|${sessionID}`
  return kind === "md" ? `${base}|md` : base
}

/**
 * New keys are `share:<endpoint>|<directory>|<sessionID>` for web and
 * `share:<endpoint>|<directory>|<sessionID>|md` for Markdown. Legacy keys
 * `share:<directory>:<sessionID>` are accepted as web shares so existing
 * installs migrate without losing their active share.
 */
export function parseShareKey(key: string): ShareKey | undefined {
  if (!key.startsWith(SHARE_PREFIX)) return undefined
  let rest = key.slice(SHARE_PREFIX.length)
  let kind: ShareKind = "web"
  if (rest.endsWith("|md")) {
    kind = "md"
    rest = rest.slice(0, -3)
  }

  const firstPipe = rest.indexOf("|")
  const lastPipe = rest.lastIndexOf("|")
  if (firstPipe > 0 && lastPipe > firstPipe) {
    const endpoint = rest.slice(0, firstPipe)
    const directory = rest.slice(firstPipe + 1, lastPipe)
    const sessionID = rest.slice(lastPipe + 1)
    if (endpoint && directory && sessionID) return { endpoint, directory, sessionID, kind }
  }

  const separator = rest.lastIndexOf(":")
  if (separator <= 0) return undefined
  const directory = rest.slice(0, separator)
  const sessionID = rest.slice(separator + 1)
  if (!directory || !sessionID) return undefined
  return { directory, sessionID, kind }
}
