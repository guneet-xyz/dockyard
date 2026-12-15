import { describe, expect, it } from "vitest"
import { z } from "zod"

import {
  apiError,
  assertSameOrigin,
  HttpError,
  jsonBody,
  readBodyBytes,
  readBodyText,
} from "@/lib/http"

function streamingRequest(
  chunks: Uint8Array[],
  headers?: HeadersInit,
): {
  request: Request
  getPulls: () => number
  wasCanceled: () => boolean
} {
  let index = 0
  let pulls = 0
  let canceled = false
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++
        if (index >= chunks.length) {
          controller.close()
          return
        }
        controller.enqueue(chunks[index++]!)
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 },
  )
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  }
  return {
    request: new Request("http://localhost/api/test", init),
    getPulls: () => pulls,
    wasCanceled: () => canceled,
  }
}

describe("HTTP security", () => {
  it("accepts only the configured origin for browser writes", () => {
    process.env.APP_URL = "https://registry.example.com"
    expect(() =>
      assertSameOrigin(
        new Request("https://registry.example.com/api/auth/login", {
          headers: { origin: "https://registry.example.com" },
        }),
      ),
    ).not.toThrow()
    expect(() =>
      assertSameOrigin(
        new Request("https://registry.example.com/api/auth/login", {
          headers: { origin: "https://evil.example.com" },
        }),
      ),
    ).toThrow(HttpError)
    expect(() =>
      assertSameOrigin(
        new Request("https://registry.example.com/api/auth/login"),
      ),
    ).toThrow(HttpError)
    delete process.env.APP_URL
  })

  it("rejects oversized JSON payloads with HTTP 413", async () => {
    await expect(
      jsonBody(
        new Request("http://localhost", {
          method: "POST",
          body: "x".repeat(16385),
        }),
      ),
    ).rejects.toMatchObject({
      status: 413,
      message: "Request body is too large.",
    })
  })

  it("aborts streaming reads early as soon as maxBytes is exceeded", async () => {
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(4096))
    const { request, getPulls, wasCanceled } = streamingRequest(chunks)

    await expect(readBodyBytes(request, 8192)).rejects.toMatchObject({
      status: 413,
      message: "Request body is too large.",
    })
    expect(getPulls()).toBe(3)
    expect(wasCanceled()).toBe(true)
  })

  it("rejects oversized Content-Length upfront without reading the stream", async () => {
    const chunks = [new Uint8Array(16)]
    const { request, getPulls } = streamingRequest(chunks, {
      "content-length": "1024",
    })

    await expect(
      readBodyBytes(request, 512, "Custom too large."),
    ).rejects.toMatchObject({
      status: 413,
      message: "Custom too large.",
    })
    expect(getPulls()).toBe(0)
    expect(request.bodyUsed).toBe(false)
  })

  it.each(["not-a-number", "-5", "12.5", "1e6", "9".repeat(400), ""])(
    "falls through to streaming enforcement for malformed Content-Length %j",
    async (headerValue) => {
      const small = streamingRequest([Buffer.from('{"ok":true}')], {
        "content-length": headerValue,
      })
      expect(await jsonBody(small.request, 64)).toEqual({ ok: true })

      const large = streamingRequest(
        [new Uint8Array(40), new Uint8Array(40), new Uint8Array(40)],
        { "content-length": headerValue },
      )
      await expect(readBodyBytes(large.request, 64)).rejects.toMatchObject({
        status: 413,
      })
      expect(large.getPulls()).toBe(2)
      expect(large.wasCanceled()).toBe(true)
    },
  )

  it("enforces streaming byte limit even when Content-Length under-reports body size", async () => {
    const { request, getPulls, wasCanceled } = streamingRequest(
      [new Uint8Array(32), new Uint8Array(32), new Uint8Array(32)],
      { "content-length": "10" },
    )
    await expect(readBodyBytes(request, 50)).rejects.toMatchObject({
      status: 413,
    })
    expect(getPulls()).toBe(2)
    expect(wasCanceled()).toBe(true)
  })

  it("counts multi-byte UTF-8 characters by byte length rather than UTF-16 code units", async () => {
    // "€" is 1 UTF-16 code unit but 3 UTF-8 bytes; 6000 of them is 6008 chars (< 16384) but 18008 bytes (> 16384).
    const payload = JSON.stringify({ text: "€".repeat(6000) })
    expect(payload.length).toBeLessThan(16_384)
    expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(16_384)

    await expect(
      jsonBody(
        new Request("http://localhost", {
          method: "POST",
          body: payload,
        }),
      ),
    ).rejects.toMatchObject({ status: 413 })
  })

  it("decodes multi-byte UTF-8 characters split across chunks and allows exact maxBytes", async () => {
    const encoded = Buffer.from(JSON.stringify({ symbol: "€" }), "utf8")
    const splitAt = encoded.indexOf(0xe2) + 2
    const { request } = streamingRequest([
      encoded.subarray(0, splitAt),
      encoded.subarray(splitAt),
    ])
    expect(await jsonBody(request, encoded.byteLength)).toEqual({
      symbol: "€",
    })
  })

  it("handles empty and null bodies gracefully", async () => {
    const nullBodyRequest = new Request("http://localhost", { method: "POST" })
    expect(nullBodyRequest.body).toBeNull()
    expect(await readBodyBytes(nullBodyRequest, 1024)).toEqual(Buffer.alloc(0))
    expect(await readBodyText(nullBodyRequest, 1024)).toBe("")
    await expect(jsonBody(nullBodyRequest, 1024)).rejects.toBeInstanceOf(
      SyntaxError,
    )
  })

  it("maps authorization and validation errors without leaking internals", async () => {
    expect(apiError(new HttpError(403, "Not allowed")).status).toBe(403)
    const result = z.string().safeParse(123)
    if (!result.success) expect(apiError(result.error).status).toBe(400)
    expect(apiError(new SyntaxError()).status).toBe(400)
  })
})
