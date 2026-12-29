import { describe, expect, test } from "bun:test"
import { compactSnapshotForMarkdown, ShareSnapshotSchema, type ValidShareSnapshot } from "./payload"
import { renderMarkdown } from "./markdown"

function fullSnapshot(): ValidShareSnapshot {
  return ShareSnapshotSchema.parse({
    v: 1,
    title: "Test session",
    createdAt: 1_700_000_000_000,
    source: { app: "opencode", version: "2.6.4" },
    session: {
      id: "ses_1",
      agent: "build",
      model: { providerID: "test", id: "model" },
      running: true,
      reverted: false,
    },
    messages: [
      {
        role: "user",
        time: 1,
        text: "Please inspect the repo",
        files: [{ name: "notes.md", mime: "text/markdown" }],
      },
      {
        role: "assistant",
        time: 2,
        completed: 3,
        agent: "build",
        model: { providerID: "test", id: "model" },
        content: [
          { type: "reasoning", text: "SECRET_THINKING", durationMs: 1200 },
          { type: "text", text: "I will run the tests." },
          {
            type: "tool",
            name: "bash",
            status: "completed",
            input: { command: "bun test", extra: "ignored" },
            output: "SECRET_TOOL_OUTPUT",
            durationMs: 1500,
          },
          {
            type: "tool",
            name: "read",
            status: "error",
            input: { filePath: "/repo/missing.ts" },
            error: "SECRET_TOOL_ERROR",
          },
        ],
        cost: 0.25,
        tokens: { input: 10, output: 5, reasoning: 2 },
      },
      {
        role: "shell",
        time: 4,
        command: "git status",
        output: "SECRET_SHELL_OUTPUT",
        exit: 0,
        status: "exited",
      },
      {
        role: "notice",
        kind: "compaction",
        time: 5,
        text: "Earlier context was compacted.",
      },
    ],
  })
}

describe("compactSnapshotForMarkdown", () => {
  test("stores only visible text, attachments, notices, and displayed session metadata", () => {
    const compact = compactSnapshotForMarkdown(fullSnapshot())
    expect(ShareSnapshotSchema.safeParse(compact).success).toBe(true)
    const raw = JSON.stringify(compact)
    expect(raw).not.toContain("SECRET_THINKING")
    expect(raw).not.toContain("SECRET_TOOL_OUTPUT")
    expect(raw).not.toContain("SECRET_TOOL_ERROR")
    expect(raw).not.toContain("SECRET_SHELL_OUTPUT")
    expect(raw).not.toContain("bun test")
    expect(raw).not.toContain("git status")
    expect(raw).not.toContain("/repo/missing.ts")
    expect(raw).not.toContain('"tool"')
    expect(raw).not.toContain('"shell"')
    expect(raw).not.toContain('"reasoning"')

    expect(compact.messages).toEqual([
      {
        role: "user",
        time: 1,
        text: "Please inspect the repo",
        files: [{ name: "notes.md", mime: "text/markdown" }],
      },
      {
        role: "assistant",
        time: 2,
        content: [{ type: "text", text: "I will run the tests." }],
      },
      {
        role: "notice",
        kind: "compaction",
        time: 5,
        text: "Earlier context was compacted.",
      },
    ])
    expect(compact.session).toEqual({
      agent: "build",
      model: { providerID: "test", id: "model" },
    })
    expect(compact.privacy?.detailsOmitted).toBe(true)
    expect(compact.privacy?.truncated).toBe(true)
  })

  test("drops tool-only assistant steps and preserves source privacy signals", () => {
    const snapshot = fullSnapshot()
    snapshot.privacy = { bodyTruncated: true, redacted: ["token"] }
    const compact = compactSnapshotForMarkdown(snapshot)
    expect(compact.messages[0]).toEqual(snapshot.messages[0])
    expect(compact.privacy?.bodyTruncated).toBe(true)
    expect(compact.privacy?.redacted).toEqual(["token"])
  })

  test("keeps a visible system notice when only hidden activity exists", () => {
    const snapshot = ShareSnapshotSchema.parse({
      v: 1,
      title: "Tool only",
      createdAt: 10,
      source: { app: "opencode", version: "2.6.4" },
      session: {},
      messages: [
        {
          role: "assistant",
          time: 2,
          content: [
            { type: "reasoning", text: "SECRET_THINKING" },
            {
              type: "tool",
              name: "shell",
              status: "completed",
              input: { command: "git status" },
              output: "SECRET_OUTPUT",
            },
          ],
        },
      ],
    })
    const compact = compactSnapshotForMarkdown(snapshot)
    expect(ShareSnapshotSchema.safeParse(compact).success).toBe(true)
    expect(compact.messages).toEqual([
      {
        role: "notice",
        kind: "system",
        time: 10,
        text: "No visible conversation messages were included in this share.",
      },
    ])
    expect(JSON.stringify(compact)).not.toContain("SECRET_")
    expect(JSON.stringify(compact)).not.toContain("git status")
  })
})

describe("renderMarkdown", () => {
  const meta = {
    id: "share_1234567890abcdef",
    updatedAt: 1_700_000_100_000,
    publicBaseUrl: "https://share.example.test",
    stats: { turns: 64, messages: 333, tools: 406 },
  }

  test("renders a pure dialogue transcript with displayed stats", () => {
    const compact = compactSnapshotForMarkdown(fullSnapshot())
    const md = renderMarkdown(compact, meta)

    expect(md).toContain("# Test session")
    expect(md).toContain("> Link: https://share.example.test/s/share_1234567890abcdef.md")
    expect(md).toContain("> Stats: 64 turns · 333 messages · 406 tools")
    expect(md).toContain("## User")
    expect(md).toContain("Please inspect the repo")
    expect(md).toContain("Attachments: `notes.md`")
    expect(md).toContain("## Assistant")
    expect(md).toContain("I will run the tests.")
    expect(md).toContain("## Compaction notice")
    expect(md).toContain("Earlier context was compacted.")
    expect(md).toContain("Thinking, tool calls, and shell output are omitted")
    expect(md).not.toContain("SECRET_")
    expect(md).not.toContain("bun test")
    expect(md).not.toContain("git status")
    expect(md).not.toContain("## Shell")
    expect(md).not.toContain("- `bash`")
    expect(md).not.toContain("- `read`")

    expect(md.endsWith("\n")).toBe(true)
  })

  test("never renders reasoning, tools, or shell even if given an uncompacted snapshot", () => {
    const md = renderMarkdown(fullSnapshot(), { ...meta, stats: undefined })
    expect(md).toContain("I will run the tests.")
    expect(md).not.toContain("SECRET_THINKING")
    expect(md).not.toContain("SECRET_TOOL_OUTPUT")
    expect(md).not.toContain("SECRET_TOOL_ERROR")
    expect(md).not.toContain("SECRET_SHELL_OUTPUT")
    expect(md).not.toContain("bun test")
    expect(md).not.toContain("git status")
    expect(md).not.toContain("## Shell")
  })
})
