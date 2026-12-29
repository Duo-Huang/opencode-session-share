import type { ShareAssistantPart, ShareMessage } from "../../../shared/types"
import { viewStats, type ValidShareSnapshot } from "./payload"

export type MarkdownMeta = {
  id: string
  updatedAt: number
  publicBaseUrl: string
}

function formatDate(ms: number) {
  return new Date(ms).toISOString()
}

function formatDuration(ms: number) {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  return `${minutes}m ${rest}s`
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

function codeBlock(value: string, lang = "") {
  const text = value.replace(/\r\n?/g, "\n").replace(/\n+$/, "")
  const runs = text.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}${lang}\n${text}\n${fence}`
}

function toolHint(input: unknown) {
  if (typeof input === "string") return oneLine(input).slice(0, 200)
  if (!input || typeof input !== "object" || Array.isArray(input)) return ""
  const record = input as Record<string, unknown>
  for (const key of ["command", "cmd", "filePath", "path", "pattern", "query", "url", "description"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) return oneLine(value).slice(0, 200)
  }
  return ""
}

function toolLine(part: Extract<ShareAssistantPart, { type: "tool" }>) {
  const hint = toolHint(part.input)
  const duration = part.durationMs !== undefined ? ` · ${formatDuration(part.durationMs)}` : ""
  return `- ${inlineCode(part.name)}${hint ? ` ${inlineCode(hint)}` : ""} · ${part.status}${duration}`
}

function renderAssistant(parts: ShareAssistantPart[]) {
  const blocks: string[] = []
  const tools: string[] = []
  const flushTools = () => {
    if (!tools.length) return
    blocks.push(tools.join("\n"))
    tools.length = 0
  }

  for (const part of parts) {
    if (part.type === "text") {
      flushTools()
      if (part.text.trim()) blocks.push(part.text.trim())
      continue
    }
    if (part.type === "tool") {
      tools.push(toolLine(part))
    }
    // Reasoning parts are intentionally never rendered. Markdown shares are
    // compacted before storage, so this is defense in depth.
  }
  flushTools()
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

  if (message.role === "shell") {
    return [
      "## Shell",
      codeBlock(message.command, "bash"),
      `Status: ${message.status}`,
    ].join("\n\n")
  }

  const heading =
    message.kind === "compaction" ? "## Compaction notice" : "## System notice"
  return [heading, message.text.trim()].filter(Boolean).join("\n\n")
}

export function renderMarkdown(snapshot: ValidShareSnapshot, meta: MarkdownMeta) {
  const stats = viewStats(snapshot)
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
      "> Note: Thinking, tool details, and shell output are omitted from this Markdown share.",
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
