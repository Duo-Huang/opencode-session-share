import type { ShareMessage } from "../../../../../shared/types"
import type { LoadedRange, PublicShare, ShareView } from "./types"

export function toShareView(data: PublicShare): ShareView {
  const { messages, page, ...meta } = data
  const loaded = new Map<number, ShareMessage>()
  messages.forEach((message, offset) => loaded.set(page.start + offset, message))
  const ranges: LoadedRange[] =
    page.end > page.start
      ? [{ start: page.start, end: page.end, bytes: page.bytes ?? 0, touchedAt: Date.now() }]
      : []
  return {
    ...meta,
    messages: loaded,
    ranges,
    total: page.total,
  }
}

export function hasBefore(view: ShareView) {
  return (view.ranges[0]?.start ?? 0) > 0
}

export function hasAfter(view: ShareView) {
  return (view.ranges.at(-1)?.end ?? 0) < view.total
}

/**
 * Rendering view of `hasAfter`. While a live append is following the tail,
 * the new total is visible before its next page has loaded; treating that gap
 * as real would briefly flip the running turn out of its running state.
 */
export function hasVisibleAfter(view: ShareView, followingTail: boolean) {
  return !followingTail && hasAfter(view)
}

/** True when at least one adjacent pair of loaded ranges has a gap. */
export function hasUnloadedGaps(view: ShareView) {
  return view.ranges.some((range, index) => {
    const previous = view.ranges[index - 1]
    return previous !== undefined && previous.end < range.start
  })
}

export function modelLabels(view: ShareView) {
  const models = new Set<string>()
  if (view.session.model) models.add(`${view.session.model.providerID}/${view.session.model.id}`)
  for (const message of view.messages.values()) {
    if (message.role === "assistant" && message.model) {
      models.add(`${message.model.providerID}/${message.model.id}`)
    }
  }
  return [...models]
}
