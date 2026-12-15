import { execFileSync } from "node:child_process"
import { createPublicKey } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { jwtVerify } from "jose"
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

const certDir = mkdtempSync(join(tmpdir(), "dockyard-token-test-"))
const keyPath = join(certDir, "token.key")
const certPath = join(certDir, "token.crt")

execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=dockyard-test",
  ],
  { stdio: "ignore" },
)

const publicKey = createPublicKey(readFileSync(certPath, "utf8"))

process.env.REGISTRY_TOKEN_KEY_PATH = keyPath
process.env.REGISTRY_TOKEN_CERT_PATH = certPath

const {
  resetServiceTokenCache,
  SERVICE_TOKEN_CACHE_MAX_ENTRIES,
  SERVICE_TOKEN_REFRESH_MARGIN_MS,
  SERVICE_TOKEN_SUBJECT,
  SERVICE_TOKEN_TTL_SECONDS,
  serviceRegistryToken,
  serviceRepositoryPullTokens,
  signRegistryToken,
} = await import("@/lib/registry-token")

beforeEach(() => {
  resetServiceTokenCache()
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"))
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(() => {
  rmSync(certDir, { recursive: true, force: true })
})

describe("internal service registry token caching and batching", () => {
  it("reuses the exact same signed JWT within TTL and normalizes scope order", async () => {
    const first = await serviceRegistryToken([
      { type: "repository", name: "team/b", actions: ["pull"] },
      { type: "repository", name: "team/a", actions: ["pull"] },
    ])
    const second = await serviceRegistryToken([
      { type: "repository", name: "team/a", actions: ["pull", "pull"] },
      { type: "repository", name: "team/b", actions: ["pull"] },
    ])
    expect(second).toBe(first)

    const { payload } = await jwtVerify(first, publicKey)
    expect(payload.sub).toBe(SERVICE_TOKEN_SUBJECT)
    expect(payload.access).toEqual([
      { type: "repository", name: "team/a", actions: ["pull"] },
      { type: "repository", name: "team/b", actions: ["pull"] },
    ])
  })

  it("coalesces concurrent signing requests for the same service scope", async () => {
    const scope = [{ type: "registry", name: "catalog", actions: ["*"] }]
    const tokens = await Promise.all(
      Array.from({ length: 6 }, () => serviceRegistryToken(scope)),
    )
    expect(new Set(tokens).size).toBe(1)
  })

  it("rotates the cached JWT once less than the refresh margin remains", async () => {
    const scope = [{ type: "repository", name: "team/app", actions: ["pull"] }]
    const initial = await serviceRegistryToken(scope)

    // Still >= 60s remaining: keep reusing the same token.
    vi.setSystemTime(
      Date.now() +
        SERVICE_TOKEN_TTL_SECONDS * 1000 -
        SERVICE_TOKEN_REFRESH_MARGIN_MS,
    )
    expect(await serviceRegistryToken(scope)).toBe(initial)

    // < 60s remaining: rotate to a fresh token.
    vi.setSystemTime(Date.now() + 1000)
    const rotated = await serviceRegistryToken(scope)
    expect(rotated).not.toBe(initial)
    expect(await serviceRegistryToken(scope)).toBe(rotated)
  })

  it("bounds the in-memory service token cache and evicts the oldest entries", async () => {
    const firstScope = [
      { type: "repository", name: "team/repo-0", actions: ["pull"] },
    ]
    const firstToken = await serviceRegistryToken(firstScope)

    for (let i = 1; i <= SERVICE_TOKEN_CACHE_MAX_ENTRIES; i++) {
      await serviceRegistryToken([
        { type: "repository", name: `team/repo-${i}`, actions: ["pull"] },
      ])
    }

    // Entry 0 was evicted when entry MAX was inserted, so it must re-sign.
    const reissued = await serviceRegistryToken(firstScope)
    expect(reissued).not.toBe(firstToken)
  })

  it("batches repository pull scopes into bounded multi-scope JWTs and reuses them", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `team/app-${i}`)
    const firstBatch = await serviceRepositoryPullTokens(names, 5)
    expect(firstBatch.size).toBe(12)
    const distinctTokens = new Set(firstBatch.values())
    expect(distinctTokens.size).toBe(3)

    // Each chunk token carries only its chunk's pull scopes.
    const scopesCovered: string[] = []
    for (const token of distinctTokens) {
      const { payload } = await jwtVerify(token, publicKey)
      const access = payload.access as Array<{
        type: string
        name: string
        actions: string[]
      }>
      expect(access.length).toBeLessThanOrEqual(5)
      for (const entry of access) {
        expect(entry.type).toBe("repository")
        expect(entry.actions).toEqual(["pull"])
        scopesCovered.push(entry.name)
      }
    }
    expect(scopesCovered.sort()).toEqual([...names].sort())

    // Subsequent call reuses the exact same 3 cached multi-scope JWTs.
    const secondBatch = await serviceRepositoryPullTokens(
      [...names].reverse(),
      5,
    )
    for (const name of names) {
      expect(secondBatch.get(name)).toBe(firstBatch.get(name))
    }
  })

  it("keeps external user/key signRegistryToken completely uncached", async () => {
    const access = [{ type: "repository", name: "team/app", actions: ["pull"] }]
    const first = await signRegistryToken("alice", access)
    const second = await signRegistryToken("alice", access)
    expect(first).not.toBe(second)
  })
})
