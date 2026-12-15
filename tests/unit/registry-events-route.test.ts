import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/pull-counts", () => ({
  pruneRecentPulls: vi.fn(),
  recordPull: vi.fn(),
  retractPublishingLookup: vi.fn(),
}))
vi.mock("@/lib/resource-locks", () => ({
  withImageResource: vi.fn(),
}))

const { POST } = await import("@/app/api/registry/events/route")

const SECRET = "a".repeat(40)
let originalSecret: string | undefined

beforeEach(() => {
  originalSecret = process.env.REGISTRY_WEBHOOK_SECRET
  process.env.REGISTRY_WEBHOOK_SECRET = SECRET
})

afterEach(() => {
  if (originalSecret === undefined) delete process.env.REGISTRY_WEBHOOK_SECRET
  else process.env.REGISTRY_WEBHOOK_SECRET = originalSecret
})

describe("POST /api/registry/events body size limits", () => {
  it("rejects oversized Content-Length upfront with 413 without reading the stream", async () => {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++
          controller.enqueue(new Uint8Array(64))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const request = new Request("http://localhost/api/registry/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${SECRET}`,
        "content-length": String(1024 * 1024 + 1),
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })

    const response = await POST(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      error: "Notification is too large.",
    })
    expect(pulls).toBe(0)
    expect(request.bodyUsed).toBe(false)
  })

  it("aborts oversized streaming webhook payloads early with 413", async () => {
    let pulls = 0
    let canceled = false
    const chunkSize = 256 * 1024
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++
          if (pulls > 10) {
            controller.close()
            return
          }
          controller.enqueue(new Uint8Array(chunkSize))
        },
        cancel() {
          canceled = true
        },
      },
      { highWaterMark: 0 },
    )
    const request = new Request("http://localhost/api/registry/events", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" })

    const response = await POST(request)
    expect(response.status).toBe(413)
    expect(await response.json()).toEqual({
      error: "Notification is too large.",
    })
    expect(pulls).toBe(5)
    expect(canceled).toBe(true)
  })

  it("returns 400 on invalid JSON within the byte cap", async () => {
    const response = await POST(
      new Request("http://localhost/api/registry/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: "{not valid json",
      }),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "Invalid JSON body." })
  })

  it("accepts a valid webhook payload within the byte cap", async () => {
    const response = await POST(
      new Request("http://localhost/api/registry/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({ events: [] }),
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })
})
