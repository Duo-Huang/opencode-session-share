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
  test("strips thinking, tool bodies, and shell output before storage", () => {
    const compact = compactSnapshotForMarkdown(fullSnapshot())
    expect(ShareSnapshotSchema.safeParse(compact).success).toBe(true)
    const raw = JSON.stringify(compact)
    expect(raw).not.toContain("SECRET_THINKING")
    expect(raw).not.toContain("SECRET_TOOL_OUTPUT")
    expect(raw).not.toContain("SECRET_TOOL_ERROR")
    expect(raw).not.toContain("SECRET_SHELL_OUTPUT")

    const assistant = compact.messages[1]
    expect(assistant.role).toBe("assistant")
    if (assistant.role !== "assistant") throw new Error("expected assistant")
    expect(assistant.content).toEqual([
      { type: "text", text: "I will run the tests." },
      {
        type: "tool",
        name: "bash",
        status: "completed",
        input: { command: "bun test" },
        durationMs: 1500,
      },
      {
        type: "tool",
        name: "read",
        status: "error",
        input: { filePath: "/repo/missing.ts" },
      },
    ])

    const shell = compact.messages[2]
    expect(shell).toEqual({
      role: "shell",
      time: 4,
      command: "git status",
      status: "exited",
    })
    expect(compact.privacy?.detailsOmitted).toBe(true)
    expect(compact.privacy?.truncated).toBe(true)
  })

  test("keeps visible text and preserves source privacy signals", () => {
    const snapshot = fullSnapshot()
    snapshot.privacy = { bodyTruncated: true, redacted: ["token"] }
    const compact = compactSnapshotForMarkdown(snapshot)
    expect(compact.messages[0]).toEqual(snapshot.messages[0])
    expect(compact.privacy?.bodyTruncated).toBe(true)
    expect(compact.privacy?.redacted).toEqual(["token"])
  })
})

describe("renderMarkdown", () => {
  const meta = {
    id: "share_1234567890abcdef",
    updatedAt: 1_700_000_100_000,
    publicBaseUrl: "https://share.example.test",
  }

  test("renders a clean, agent-readable transcript", () => {
    const compact = compactSnapshotForMarkdown(fullSnapshot())
    const md = renderMarkdown(compact, meta)

    expect(md).toContain("# Test session")
    expect(md).toContain("> Link: https://share.example.test/s/share_1234567890abcdef.md")
    expect(md).toContain("## User")
    expect(md).toContain("Please inspect the repo")
    expect(md).toContain("Attachments: `notes.md`")
    expect(md).toContain("## Assistant")
    expect(md).toContain("I will run the tests.")
    expect(md).toContain("- `bash` `bun test` · completed · 1.5s")
    expect(md).toContain("- `read` `/repo/missing.ts` · error")
    expect(md).toContain("## Shell")
    expect(md).toContain("git status")
    expect(md).toContain("## Compaction notice")
    expect(md).toContain("Earlier context was compacted.")
    expect(md).toContain("Thinking, tool details, and shell output are omitted")
    expect(md).not.toContain("SECRET_")
    expect(md).not.toContain("SECRET_THINKING")
    expect(md).not.toContain("SECRET_TOOL_OUTPUT")
    expect(md).not.toContain("SECRET_SHELL_OUTPUT")

    expect(md.endsWith("\n")).toBe(true)
  })

  test("never renders reasoning or tool output even if given an uncompacted snapshot", () => {
    const md = renderMarkdown(fullSnapshot(), meta)
    expect(md).toContain("I will run the tests.")
    expect(md).not.toContain("SECRET_THINKING")
    expect(md).not.toContain("SECRET_TOOL_OUTPUT")
    expect(md).not.toContain("SECRET_TOOL_ERROR")
    expect(md).not.toContain("SECRET_SHELL_OUTPUT")
  })

  test("fences code blocks safely when command contains backticks", () => {
    const snapshot = ShareSnapshotSchema.parse({
      v: 1,
      title: "Fence",
      createdAt: 1,
      source: { app: "opencode", version: "2.6.4" },
      session: {},
      messages: [
        {
          role: "shell",
          time: 1,
          command: "echo ```hello```",
          status: "exited",
        },
      ],
    })
    const md = renderMarkdown(snapshot, meta)
    expect(md).toContain("````bash\necho ```hello```\n````")
  })
})
