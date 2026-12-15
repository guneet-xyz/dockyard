import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import {
  apiError,
  assertSameOrigin,
  clientIp,
  HttpError,
  jsonBody,
  readBodyBytes,
  readBodyText,
} from "@/lib/http"

afterEach(() => vi.unstubAllEnvs())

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

describe("clientIp extraction", () => {
  it("takes the rightmost valid IP in X-Forwarded-For when TRUSTED_PROXIES is empty, ignoring spoofed leftmost headers", () => {
    vi.stubEnv("TRUSTED_PROXIES", undefined)
    const request = new Request("http://localhost/api/auth/login", {
      headers: {
        "x-forwarded-for": "1.2.3.4, 198.51.100.9, 203.0.113.5",
      },
    })
    expect(clientIp(request)).toBe("203.0.113.5")
  })

  it("walks X-Forwarded-For right-to-left skipping TRUSTED_PROXIES IPv4 CIDRs and ignores spoofed entries to the left", () => {
    vi.stubEnv("TRUSTED_PROXIES", "10.88.0.0/16, 172.16.0.0/12")
    const request = new Request("http://localhost/api/auth/login", {
      headers: {
        "x-forwarded-for": "198.51.100.9, 203.0.113.5, 10.88.0.2, 172.18.0.4",
      },
    })
    expect(clientIp(request)).toBe("203.0.113.5")

    // Exact CIDR boundary check: 172.32.0.1 is outside 172.16.0.0/12.
    const outsideBoundary = new Request("http://localhost/api/auth/login", {
      headers: {
        "x-forwarded-for": "198.51.100.1, 172.32.0.1, 172.31.255.254",
      },
    })
    expect(clientIp(outsideBoundary)).toBe("172.32.0.1")
  })

  it("supports IPv6 CIDRs, canonicalizes IPv6 formatting, and normalizes IPv4-mapped IPv6 addresses", () => {
    vi.stubEnv("TRUSTED_PROXIES", "10.88.0.0/16 fd00::/8 2001:db8:abcd::/48")

    const mapped = new Request("http://localhost/api/auth/login", {
      headers: {
        "x-forwarded-for": "::ffff:203.0.113.7, ::ffff:10.88.0.2",
      },
    })
    expect(clientIp(mapped)).toBe("203.0.113.7")

    const mappedHex = new Request("http://localhost/api/auth/login", {
      headers: {
        "x-forwarded-for": "::ffff:cb00:7107",
      },
    })
    expect(clientIp(mappedHex)).toBe("203.0.113.7")

    const ipv6 = new Request("http://localhost/api/auth/login", {
      headers: {
        "x-forwarded-for":
          "2001:0DB8:0000:0000:0000:0000:0000:0009, 2001:db8:abcd::1, fd12::5",
      },
    })
    expect(clientIp(ipv6)).toBe("2001:db8::9")
  })

  it("handles /0, /32, and /128 CIDR prefix edge cases cleanly", () => {
    vi.stubEnv("TRUSTED_PROXIES", "10.88.0.2/32 2001:db8::1/128")
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-forwarded-for": "10.88.0.3, 10.88.0.2" },
        }),
      ),
    ).toBe("10.88.0.3")
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-forwarded-for": "2001:db8::2, 2001:db8::1" },
        }),
      ),
    ).toBe("2001:db8::2")

    // When all hops are trusted (including via /0), return the leftmost trusted hop.
    vi.stubEnv("TRUSTED_PROXIES", "0.0.0.0/0 ::/0")
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-forwarded-for": "10.88.0.5, 10.88.0.2" },
        }),
      ),
    ).toBe("10.88.0.5")
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-forwarded-for": "2001:db8::5, fd00::1" },
        }),
      ),
    ).toBe("2001:db8::5")
  })

  it("does not trust spoofed entries to the left of a malformed hop and never falls through to X-Real-IP when X-Forwarded-For is present", () => {
    vi.stubEnv("TRUSTED_PROXIES", "10.88.0.0/16")
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: {
            "x-forwarded-for": "198.51.100.9, not-an-ip, 10.88.0.2",
            "x-real-ip": "1.2.3.4",
          },
        }),
      ),
    ).toBe("unknown")

    // Empty comma segments in X-Forwarded-For are treated as malformed and must
    // neither skip to spoofed entries on the left nor fall back to X-Real-IP.
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: {
            "x-forwarded-for": "198.51.100.9, , 10.88.0.2",
            "x-real-ip": "1.2.3.4",
          },
        }),
      ),
    ).toBe("unknown")

    vi.stubEnv("TRUSTED_PROXIES", undefined)
    for (const malformedXff of [", ,", "", "198.51.100.9, ", "not-an-ip"]) {
      expect(
        clientIp(
          new Request("http://localhost/api/auth/login", {
            headers: {
              "x-forwarded-for": malformedXff,
              "x-real-ip": "1.2.3.4",
            },
          }),
        ),
      ).toBe("unknown")
    }

    // X-Real-IP is only consulted when X-Forwarded-For is absent.
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-real-ip": "::ffff:198.51.100.12" },
        }),
      ),
    ).toBe("198.51.100.12")

    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-real-ip": "invalid-ip" },
        }),
      ),
    ).toBe("unknown")

    expect(clientIp(new Request("http://localhost/api/auth/login"))).toBe(
      "unknown",
    )
  })

  it.each([
    "fe80::%eth0",
    "::%eth0",
    "fe80::1%eth0.10",
    "::ffff:192.0.2.1%eth0",
    "fe80::1%eth0",
  ])("rejects IPv6 zone ID %j cleanly without throwing", (zonedIp) => {
    vi.stubEnv("TRUSTED_PROXIES", undefined)
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-forwarded-for": zonedIp, "x-real-ip": "203.0.113.5" },
        }),
      ),
    ).toBe("unknown")
    expect(
      clientIp(
        new Request("http://localhost/api/auth/login", {
          headers: { "x-real-ip": zonedIp },
        }),
      ),
    ).toBe("unknown")
  })
})
