import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  pruneRecentPullsIfDue: vi.fn(),
  recordPull: vi.fn(),
  retractPublishingLookup: vi.fn(),
  withImageResource: vi.fn(),
  invalidateCatalog: vi.fn(),
  invalidatePopular: vi.fn(),
}))

vi.mock("@/lib/pull-counts", () => ({
  pruneRecentPullsIfDue: mocks.pruneRecentPullsIfDue,
  recordPull: mocks.recordPull,
  retractPublishingLookup: mocks.retractPublishingLookup,
}))
vi.mock("@/lib/resource-locks", () => ({
  withImageResource: mocks.withImageResource,
}))
vi.mock("@/lib/registry", () => ({
  invalidateRegistryCatalogCache: mocks.invalidateCatalog,
}))
vi.mock("@/lib/popular", () => ({
  invalidatePopularCache: mocks.invalidatePopular,
}))

const { POST } = await import("@/app/api/registry/events/route")

const SECRET = "a".repeat(40)
let originalSecret: string | undefined

beforeEach(() => {
  vi.clearAllMocks()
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
    expect(mocks.invalidateCatalog).not.toHaveBeenCalled()
    expect(mocks.invalidatePopular).not.toHaveBeenCalled()
  })

  it("invalidates catalog and popular caches on manifest push webhooks", async () => {
    mocks.withImageResource.mockResolvedValueOnce(undefined)
    const response = await POST(
      new Request("http://localhost/api/registry/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          events: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              action: "push",
              timestamp: new Date().toISOString(),
              target: {
                repository: "team/app",
                tag: "latest",
                digest: `sha256:${"a".repeat(64)}`,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
              },
            },
          ],
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/app")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("invalidates the popular cache on pull webhooks without clearing catalog tags", async () => {
    const response = await POST(
      new Request("http://localhost/api/registry/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          events: [
            {
              id: "22222222-2222-4222-8222-222222222222",
              action: "pull",
              timestamp: new Date().toISOString(),
              request: { method: "GET", useragent: "Docker/test" },
              target: {
                repository: "team/app",
                tag: "latest",
                digest: `sha256:${"b".repeat(64)}`,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
              },
            },
          ],
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect(mocks.recordPull).toHaveBeenCalledTimes(1)
    expect(mocks.pruneRecentPullsIfDue).toHaveBeenCalledTimes(1)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateCatalog).not.toHaveBeenCalled()
  })

  it("still returns 200 and invalidates the popular cache when pull pruning fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.pruneRecentPullsIfDue.mockRejectedValueOnce(
      new Error("transient cleanup error"),
    )
    const response = await POST(
      new Request("http://localhost/api/registry/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          events: [
            {
              id: "55555555-5555-4555-8555-555555555555",
              action: "pull",
              timestamp: new Date().toISOString(),
              request: { method: "GET", useragent: "Docker/test" },
              target: {
                repository: "team/app",
                tag: "latest",
                digest: `sha256:${"d".repeat(64)}`,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
              },
            },
          ],
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(mocks.recordPull).toHaveBeenCalledTimes(1)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to prune expired pull tracking rows:",
      expect.any(Error),
    )
    warnSpy.mockRestore()
  })

  it("invalidates catalog and popular caches on external CLI delete webhooks even without mediaType", async () => {
    const response = await POST(
      new Request("http://localhost/api/registry/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          events: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              action: "delete",
              timestamp: new Date().toISOString(),
              target: {
                repository: "team/app",
                digest: `sha256:${"c".repeat(64)}`,
              },
            },
            {
              id: "44444444-4444-4444-8444-444444444444",
              action: "delete",
              timestamp: new Date().toISOString(),
              target: {
                repository: "../invalid",
              },
            },
          ],
        }),
      }),
    )
    expect(response.status).toBe(200)
    expect(mocks.invalidateCatalog).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/app")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })
})
