import type { ShareAssistantPart, ShareMessage } from "../../../shared/types"
import { viewStats, type ValidShareSnapshot } from "./payload"

export type MarkdownStats = {
  turns: number
  messages: number
  tools: number
}

export type MarkdownMeta = {
  id: string
  updatedAt: number
  publicBaseUrl: string
  stats?: MarkdownStats
}

function formatDate(ms: number) {
  return new Date(ms).toISOString()
}

function oneLine(value: string) {
  return value.replace(/\s+/g, " ").trim()
}

function inlineCode(value: string, max = 200) {
  const text = oneLine(value).slice(0, max)
  if (!text) return ""
  const ticks = text.includes("`") ? "``" : "`"
  return `${ticks}${text}${ticks}`
}

function renderAssistant(parts: ShareAssistantPart[]) {
  const blocks: string[] = []
  for (const part of parts) {
    // Tool and reasoning parts are not rendered. Markdown shares are
    // compacted before storage, so this is defense in depth for older rows.
    if (part.type !== "text") continue
    if (part.text.trim()) blocks.push(part.text.trim())
  }
  return blocks
}

function renderMessage(message: ShareMessage) {
  if (message.role === "user") {
    const parts: string[] = []
    if (message.text.trim()) parts.push(message.text.trim())
    if (message.files?.length) {
      parts.push(
        `Attachments: ${message.files
          .map((file) => inlineCode(file.name ?? file.mime))
          .join(", ")}`,
      )
    }
    if (!parts.length) return null
    return ["## User", ...parts].join("\n\n")
  }

  if (message.role === "assistant") {
    const blocks = renderAssistant(message.content)
    if (!blocks.length) return null
    return ["## Assistant", ...blocks].join("\n\n")
  }

  // Shell messages are not part of the clean Markdown transcript.
  if (message.role === "shell") return null

  const heading =
    message.kind === "compaction" ? "## Compaction notice" : "## System notice"
  return [heading, message.text.trim()].filter(Boolean).join("\n\n")
}

export function renderMarkdown(snapshot: ValidShareSnapshot, meta: MarkdownMeta) {
  const stats = meta.stats ?? viewStats(snapshot)
  const quotes = [
    `> Source: OpenCode ${oneLine(snapshot.source.version)}`,
    `> Link: ${meta.publicBaseUrl}/s/${meta.id}.md`,
    `> Created: ${formatDate(snapshot.createdAt)} · Updated: ${formatDate(meta.updatedAt)}`,
    `> Stats: ${stats.turns} turns · ${stats.messages} messages · ${stats.tools} tools`,
  ]

  const session: string[] = []
  if (snapshot.session.agent) session.push(`agent ${oneLine(snapshot.session.agent)}`)
  if (snapshot.session.model) {
    session.push(
      `${oneLine(snapshot.session.model.providerID)}/${oneLine(snapshot.session.model.id)}`,
    )
  }
  if (session.length) quotes.push(`> Session: ${session.join(" · ")}`)

  if (snapshot.privacy?.detailsOmitted) {
    quotes.push(
      "> Note: Thinking, tool calls, and shell output are omitted from this Markdown share.",
    )
  }
  if (snapshot.privacy?.bodyTruncated) {
    quotes.push("> Warning: Some message text was truncated in the source snapshot.")
  }

  const body = snapshot.messages
    .map(renderMessage)
    .filter((section): section is string => Boolean(section))

  const header = [`# ${oneLine(snapshot.title) || "OpenCode Session"}`, quotes.join("\n")]
  return `${[...header, ...body].join("\n\n").trim()}\n`
}
