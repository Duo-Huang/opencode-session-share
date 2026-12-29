import { describe, expect, test } from "bun:test"
import { endpointFromShareUrl, parseShareKey, shareKey } from "./storage"

describe("share storage keys", () => {
  test("round-trips endpoint, directory, session, and web kind", () => {
    const key = shareKey("https://share.example.com", "/Users/me/project", "ses_123")
    expect(key).toBe("share:https://share.example.com|/Users/me/project|ses_123")
    expect(parseShareKey(key)).toEqual({
      endpoint: "https://share.example.com",
      directory: "/Users/me/project",
      sessionID: "ses_123",
      kind: "web",
    })
  })

  test("round-trips a Markdown share key separately from web", () => {
    const web = shareKey("https://share.example.com", "/Users/me/project", "ses_123")
    const md = shareKey("https://share.example.com", "/Users/me/project", "ses_123", "md")
    expect(md).toBe("share:https://share.example.com|/Users/me/project|ses_123|md")
    expect(md).not.toBe(web)
    expect(parseShareKey(md)).toEqual({
      endpoint: "https://share.example.com",
      directory: "/Users/me/project",
      sessionID: "ses_123",
      kind: "md",
    })
  })

  test("accepts legacy directory keys as web shares", () => {
    expect(parseShareKey("share:/Users/me/project:ses_123")).toEqual({
      directory: "/Users/me/project",
      sessionID: "ses_123",
      kind: "web",
    })
  })

  test("falls back to a legacy key without an endpoint", () => {
    expect(shareKey("", "/Users/me/project", "ses_123")).toBe("share:/Users/me/project:ses_123")
    expect(shareKey("", "/Users/me/project", "ses_123", "md")).toBe(
      "share:/Users/me/project:ses_123|md",
    )
    expect(parseShareKey("share:/Users/me/project:ses_123|md")).toEqual({
      directory: "/Users/me/project",
      sessionID: "ses_123",
      kind: "md",
    })
  })

  test("keeps separate keys for different endpoints", () => {
    expect(shareKey("https://a.example", "/work", "ses_1")).not.toBe(
      shareKey("https://b.example", "/work", "ses_1"),
    )
  })

  test("recovers a service base path from a web or Markdown share URL", () => {
    expect(endpointFromShareUrl("https://share.example.com/s/share_1")).toBe(
      "https://share.example.com",
    )
    expect(endpointFromShareUrl("https://share.example.com/s/share_1.md")).toBe(
      "https://share.example.com",
    )
    expect(endpointFromShareUrl("https://share.example.com/base/s/share_1")).toBe(
      "https://share.example.com/base",
    )
    expect(endpointFromShareUrl("not a url")).toBeUndefined()
  })

  test("ignores unrelated keys", () => {
    expect(parseShareKey("share_consent")).toBeUndefined()
    expect(parseShareKey("share:missing-session")).toBeUndefined()
    expect(parseShareKey("other:/Users/me:ses_456")).toBeUndefined()
  })
})
