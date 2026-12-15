import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto"
import { readFile } from "node:fs/promises"
import { SignJWT } from "jose"

import { config } from "./config"

export type RegistryAccess = { type: string; name: string; actions: string[] }

export const SERVICE_TOKEN_SUBJECT = "dockyard-service"
export const SERVICE_TOKEN_TTL_SECONDS = 300
export const SERVICE_TOKEN_REFRESH_MARGIN_MS = 60_000
export const SERVICE_TOKEN_BATCH_SIZE = 50
// Keep raw `access` JSON bounded so `Authorization: Bearer <jwt>` stays well
// under 8 KiB even with an embedded RSA-4096 x5c certificate and 255-char repo names.
export const SERVICE_TOKEN_MAX_ACCESS_BYTES = 2_800
export const SERVICE_TOKEN_CACHE_MAX_ENTRIES = 256

let keyMaterial:
  | Promise<{ key: ReturnType<typeof createPrivateKey>; certificate: string }>
  | undefined

type CachedServiceToken = { token: string; expiresAtMs: number }
type PendingServiceToken = { promise: Promise<string>; invalidated: boolean }

const serviceTokenCache = new Map<string, CachedServiceToken>()
const serviceTokenPending = new Map<string, PendingServiceToken>()

function signingMaterial() {
  return (keyMaterial ??= (async () => {
    const [keyPem, certPem] = await Promise.all([
      readFile(
        /* turbopackIgnore: true */ process.env.REGISTRY_TOKEN_KEY_PATH ??
          "/certs/token.key",
        "utf8",
      ),
      readFile(
        /* turbopackIgnore: true */ process.env.REGISTRY_TOKEN_CERT_PATH ??
          "/certs/token.crt",
        "utf8",
      ),
    ])
    return {
      key: createPrivateKey(keyPem),
      certificate: new X509Certificate(certPem).raw.toString("base64"),
    }
  })())
}

export function registryTokenExpiry(
  expiresAt: Date | null = null,
  now = Math.floor(Date.now() / 1000),
) {
  return expiresAt
    ? Math.min(
        now + SERVICE_TOKEN_TTL_SECONDS,
        Math.floor(expiresAt.getTime() / 1000),
      )
    : now + SERVICE_TOKEN_TTL_SECONDS
}

export async function signRegistryToken(
  subject: string,
  access: RegistryAccess[],
  expiresAt: Date | null = null,
) {
  const { key, certificate } = await signingMaterial()
  return new SignJWT({ access })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", x5c: [certificate] })
    .setIssuer(config.issuer)
    .setAudience(config.service)
    .setSubject(subject)
    .setIssuedAt()
    .setNotBefore(Math.floor(Date.now() / 1000) - 5)
    .setExpirationTime(registryTokenExpiry(expiresAt))
    .setJti(randomUUID())
    .sign(key)
}

function normalizeAccess(access: RegistryAccess[]): RegistryAccess[] {
  const merged = new Map<
    string,
    { type: string; name: string; actions: Set<string> }
  >()
  for (const entry of access) {
    const key = JSON.stringify([entry.type, entry.name])
    let current = merged.get(key)
    if (!current) {
      current = { type: entry.type, name: entry.name, actions: new Set() }
      merged.set(key, current)
    }
    for (const action of entry.actions) current.actions.add(action)
  }
  return [...merged.values()]
    .map((entry) => ({
      type: entry.type,
      name: entry.name,
      actions: [...entry.actions].sort(),
    }))
    .sort(
      (a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name),
    )
}

function storeServiceToken(key: string, token: string, expiresAtMs: number) {
  const nowMs = Date.now()
  serviceTokenCache.delete(key)
  if (serviceTokenCache.size >= SERVICE_TOKEN_CACHE_MAX_ENTRIES) {
    for (const [entryKey, entry] of serviceTokenCache) {
      if (entry.expiresAtMs - nowMs < SERVICE_TOKEN_REFRESH_MARGIN_MS)
        serviceTokenCache.delete(entryKey)
    }
  }
  while (serviceTokenCache.size >= SERVICE_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = serviceTokenCache.keys().next().value
    if (oldest === undefined) break
    serviceTokenCache.delete(oldest)
  }
  serviceTokenCache.set(key, { token, expiresAtMs })
}

export function resetServiceTokenCache() {
  serviceTokenCache.clear()
  for (const pending of serviceTokenPending.values()) pending.invalidated = true
  serviceTokenPending.clear()
}

// Cache internal service tokens only; external user/key tokens always use signRegistryToken directly.
export async function serviceRegistryToken(
  access: RegistryAccess[],
): Promise<string> {
  const normalized = normalizeAccess(access)
  const key = JSON.stringify(normalized)
  const nowMs = Date.now()
  const cached = serviceTokenCache.get(key)
  if (cached) {
    if (cached.expiresAtMs - nowMs >= SERVICE_TOKEN_REFRESH_MARGIN_MS) {
      serviceTokenCache.delete(key)
      serviceTokenCache.set(key, cached)
      return cached.token
    }
    serviceTokenCache.delete(key)
  }
  const existing = serviceTokenPending.get(key)
  if (existing) return existing.promise
  const expiresAtMs = registryTokenExpiry(null, Math.floor(nowMs / 1000)) * 1000
  const entry: PendingServiceToken = {
    invalidated: false,
    promise: undefined as unknown as Promise<string>,
  }
  entry.promise = signRegistryToken(SERVICE_TOKEN_SUBJECT, normalized)
    .then((token) => {
      if (!entry.invalidated) storeServiceToken(key, token, expiresAtMs)
      return token
    })
    .finally(() => {
      if (serviceTokenPending.get(key) === entry)
        serviceTokenPending.delete(key)
    })
  serviceTokenPending.set(key, entry)
  return entry.promise
}

// Batch repository pull scopes into bounded multi-scope JWTs so catalog refreshes
// sign O(N / batchSize) tokens on cold start and 0 tokens while cached, while
// staying safely within HTTP Authorization header limits for long repository names.
export async function serviceRepositoryPullTokens(
  names: string[],
  batchSize = SERVICE_TOKEN_BATCH_SIZE,
  maxAccessBytes = SERVICE_TOKEN_MAX_ACCESS_BYTES,
): Promise<Map<string, string>> {
  const unique = [...new Set(names)].sort()
  const tokens = new Map<string, string>()
  const size = Math.max(1, batchSize)
  const byteBudget = Math.max(1, maxAccessBytes)
  const chunks: RegistryAccess[][] = []
  let current: RegistryAccess[] = []
  let currentBytes = 2 // JSON array brackets `[]`

  for (const name of unique) {
    const scope: RegistryAccess = {
      type: "repository",
      name,
      actions: ["pull"],
    }
    const entryBytes = Buffer.byteLength(JSON.stringify(scope))
    const addedBytes = current.length ? entryBytes + 1 : entryBytes
    if (
      current.length > 0 &&
      (current.length >= size || currentBytes + addedBytes > byteBudget)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 2
    }
    current.push(scope)
    currentBytes += current.length === 1 ? entryBytes : entryBytes + 1
  }
  if (current.length) chunks.push(current)

  for (const chunk of chunks) {
    const token = await serviceRegistryToken(chunk)
    for (const scope of chunk) tokens.set(scope.name, token)
  }
  return tokens
}
