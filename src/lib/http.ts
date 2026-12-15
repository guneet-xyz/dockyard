import { NextResponse } from "next/server"
import { ZodError } from "zod"

import { config } from "./config"
import { isIpTrusted, parseIp } from "./ip"

export const DEFAULT_JSON_BODY_BYTES = 16_384

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export function clientIp(request: Request): string {
  const forwardedFor = request.headers.get("x-forwarded-for")
  if (forwardedFor !== null) {
    const trustedProxies = config.trustedProxies
    const hops = forwardedFor.split(",").map((part) => part.trim())
    let fallbackTrusted: string | null = null
    for (let index = hops.length - 1; index >= 0; index--) {
      const hop = hops[index]!
      const parsed = hop ? parseIp(hop) : null
      if (!parsed) {
        // Stop on any empty or malformed hop so an untrusted client cannot smuggle
        // an IP to its left or force fallback to a spoofable X-Real-IP header.
        return "unknown"
      }
      if (isIpTrusted(parsed, trustedProxies)) {
        fallbackTrusted = parsed.normalized
        continue
      }
      return parsed.normalized
    }
    return fallbackTrusted ?? "unknown"
  }
  const realIp = request.headers.get("x-real-ip")
  if (realIp) {
    const parsed = parseIp(realIp)
    if (parsed) return parsed.normalized
  }
  return "unknown"
}

export function assertSameOrigin(request: Request) {
  const origin = request.headers.get("origin")
  if (!origin || origin !== new URL(config.appUrl).origin)
    throw new HttpError(403, "Request origin is not allowed.")
}

export function apiError(error: unknown) {
  if (error instanceof HttpError)
    return NextResponse.json({ error: error.message }, { status: error.status })
  if (error instanceof ZodError)
    return NextResponse.json(
      { error: error.issues[0]?.message ?? "Invalid input." },
      { status: 400 },
    )
  if (error instanceof SyntaxError)
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 })
  console.error(error)
  return NextResponse.json(
    { error: "Something went wrong. Check the service logs and try again." },
    { status: 500 },
  )
}

function parseContentLength(value: string | null): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const length = Number(trimmed)
  return Number.isFinite(length) ? length : null
}

export async function readBodyBytes(
  request: Request,
  maxBytes: number,
  tooLargeMessage = "Request body is too large.",
): Promise<Buffer> {
  const declaredLength = parseContentLength(
    request.headers.get("content-length"),
  )
  if (declaredLength !== null && declaredLength > maxBytes)
    throw new HttpError(413, tooLargeMessage)
  if (!request.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let totalBytes = 0
  const reader = request.body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new HttpError(413, tooLargeMessage)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, totalBytes)
}

export async function readBodyText(
  request: Request,
  maxBytes: number,
  tooLargeMessage = "Request body is too large.",
): Promise<string> {
  const bytes = await readBodyBytes(request, maxBytes, tooLargeMessage)
  return new TextDecoder().decode(bytes)
}

export async function jsonBody(
  request: Request,
  maxBytes = DEFAULT_JSON_BODY_BYTES,
) {
  const text = await readBodyText(
    request,
    maxBytes,
    "Request body is too large.",
  )
  return JSON.parse(text)
}
