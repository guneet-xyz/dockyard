import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DatabaseExecutor } from "@/lib/db"
import { projects, repositories } from "@/lib/db/schema"
import type { SessionUser } from "@/lib/types"

const mocks = vi.hoisted(() => ({
  serviceRegistryToken: vi.fn(),
  serviceRepositoryPullTokens: vi.fn(),
  pullTotals: vi.fn(),
  logos: vi.fn(),
}))

vi.mock("@/lib/registry-token", () => ({
  serviceRegistryToken: mocks.serviceRegistryToken,
  serviceRepositoryPullTokens: mocks.serviceRepositoryPullTokens,
}))
vi.mock("@/lib/pull-counts", () => ({
  repositoryPullTotals: mocks.pullTotals,
}))
vi.mock("@/lib/logo-references", () => ({
  logoReferences: mocks.logos,
}))

const {
  deleteManifest,
  invalidateRegistryCatalogCache,
  listRepositories,
  listTags,
  REGISTRY_CATALOG_CACHE_TTL_MS,
  repositoryExists,
} = await import("@/lib/registry")

const admin: SessionUser = {
  id: "admin-1",
  username: "admin",
  name: "Admin",
  role: "admin",
  enabled: true,
}

type RepoRow = {
  name: string
  description: string
  visibility: "public" | "private"
  updatedAt: Date
  deletedAt: Date | null
}
type ProjectRow = {
  name: string
  description: string
  visibility: "public" | "private"
  updatedAt: Date
  deletedAt: Date | null
}

function makeConnection(
  repoRows: RepoRow[],
  projectRows: ProjectRow[],
  counts = { repositories: 0, projects: 0 },
) {
  const connection = {
    select: () => ({
      from: (table: unknown) => {
        if (table === repositories) {
          counts.repositories++
          const result = Promise.resolve(repoRows)
          return Object.assign(result, {
            where: () => ({ limit: async () => repoRows.slice(0, 1) }),
          })
        }
        if (table === projects) {
          counts.projects++
          return Promise.resolve(projectRows)
        }
        return Promise.resolve([])
      },
    }),
  } as unknown as DatabaseExecutor
  return { connection, counts }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  invalidateRegistryCatalogCache()
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"))
  mocks.serviceRegistryToken.mockResolvedValue("svc-single-token")
  mocks.serviceRepositoryPullTokens.mockImplementation(
    async (names: string[]) =>
      new Map(names.map((name) => [name, `batched:${names.join(",")}`])),
  )
  mocks.pullTotals.mockResolvedValue(new Map<string, number>())
  mocks.logos.mockResolvedValue(new Map<string, string>())
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  invalidateRegistryCatalogCache()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Distribution catalog and tag-summary caching", () => {
  it("caches catalog and tag summaries with batched multi-scope tokens and expires after TTL", async () => {
    const repoRows: RepoRow[] = [
      {
        name: "team/a",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        name: "team/b",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]
    const { connection } = makeConnection(repoRows, [])

    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog"))
        return new Response(
          JSON.stringify({ repositories: ["team/a", "team/b"] }),
        )
      if (url.includes("/v2/team/a/tags/list"))
        return new Response(JSON.stringify({ tags: ["v1"] }))
      if (url.includes("/v2/team/b/tags/list"))
        return new Response(JSON.stringify({ tags: ["v2", "latest"] }))
      return new Response(null, { status: 404 })
    })

    const first = await listRepositories(null, connection)
    expect(first.map((r) => [r.name, r.tags])).toEqual([
      ["team/a", ["v1"]],
      ["team/b", ["v2", "latest"]],
    ])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(mocks.serviceRepositoryPullTokens).toHaveBeenCalledTimes(1)
    expect(mocks.serviceRepositoryPullTokens).toHaveBeenCalledWith([
      "team/a",
      "team/b",
    ])

    // Both tag requests carried the shared batched token.
    const tagAuthHeaders = fetchMock.mock.calls
      .filter(([url]) => String(url).includes("/tags/list"))
      .map(
        ([, init]) => (init as RequestInit).headers as Record<string, string>,
      )
      .map((headers) => headers.Authorization)
    expect(tagAuthHeaders).toEqual([
      "Bearer batched:team/a,team/b",
      "Bearer batched:team/a,team/b",
    ])

    // Second call within TTL hits cache: 0 additional HTTP or token calls.
    const second = await listRepositories(null, connection)
    expect(second.map((r) => [r.name, r.tags])).toEqual([
      ["team/a", ["v1"]],
      ["team/b", ["v2", "latest"]],
    ])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(mocks.serviceRepositoryPullTokens).toHaveBeenCalledTimes(1)

    // After TTL expires, Distribution is queried again.
    vi.setSystemTime(Date.now() + REGISTRY_CATALOG_CACHE_TTL_MS + 1)
    await listRepositories(null, connection)
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(mocks.serviceRepositoryPullTokens).toHaveBeenCalledTimes(2)
  })

  it("coalesces concurrent listRepositories calls via singleflight", async () => {
    const repoRows: RepoRow[] = [
      {
        name: "team/a",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        name: "team/b",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]
    const { connection } = makeConnection(repoRows, [])

    let releaseCatalog!: () => void
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve
    })
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog")) {
        await catalogGate
        return new Response(
          JSON.stringify({ repositories: ["team/a", "team/b"] }),
        )
      }
      if (url.includes("/v2/team/a/tags/list"))
        return new Response(JSON.stringify({ tags: ["v1"] }))
      if (url.includes("/v2/team/b/tags/list"))
        return new Response(JSON.stringify({ tags: ["v2"] }))
      return new Response(null, { status: 404 })
    })

    const callers = Promise.all([
      listRepositories(null, connection),
      listRepositories(null, connection),
      listRepositories(null, connection),
      listRepositories(null, connection),
    ])
    releaseCatalog()
    const results = await callers

    for (const list of results) {
      expect(list.map((r) => r.name)).toEqual(["team/a", "team/b"])
    }
    // 1 _catalog + 1 team/a tags + 1 team/b tags across all 4 concurrent callers.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(mocks.serviceRepositoryPullTokens).toHaveBeenCalledTimes(1)
  })

  it("enforces strict per-caller DB visibility isolation even when catalog and tags are cached", async () => {
    const repoRows: RepoRow[] = [
      {
        name: "team/public",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        name: "team/secret",
        description: "",
        visibility: "private",
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]
    const { connection } = makeConnection(repoRows, [])

    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog"))
        return new Response(
          JSON.stringify({ repositories: ["team/public", "team/secret"] }),
        )
      if (url.includes("/v2/team/public/tags/list"))
        return new Response(JSON.stringify({ tags: ["v1"] }))
      if (url.includes("/v2/team/secret/tags/list"))
        return new Response(JSON.stringify({ tags: ["top-secret"] }))
      return new Response(null, { status: 404 })
    })

    // Admin warms the Distribution cache with both public and private repos.
    const adminList = await listRepositories(admin, connection)
    expect(adminList.map((r) => r.name)).toEqual(["team/public", "team/secret"])

    // Anonymous caller reads from warm Distribution cache, but private repo is excluded.
    const guestList = await listRepositories(null, connection)
    expect(guestList.map((r) => r.name)).toEqual(["team/public"])
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Flipping team/public to private in DB hides it immediately without waiting for TTL.
    repoRows[0].visibility = "private"
    const afterPrivate = await listRepositories(null, connection)
    expect(afterPrivate).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("bypasses the catalog tag-summary cache for direct listTags, repositoryExists, and includeDeleted listing", async () => {
    const repoRows: RepoRow[] = [
      {
        name: "team/app",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]
    const { connection } = makeConnection(repoRows, [])

    let tags = ["v1"]
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog"))
        return new Response(JSON.stringify({ repositories: ["team/app"] }))
      if (url.includes("/v2/team/app/tags/list"))
        return new Response(JSON.stringify({ tags }))
      return new Response(null, { status: 404 })
    })

    // Warm catalog cache with ["v1"].
    expect((await listRepositories(null, connection))[0].tags).toEqual(["v1"])
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Direct CLI push adds "v2" before webhook arrives.
    tags = ["v1", "v2"]

    // Direct listTags() must bypass cache and see ["v1", "v2"] immediately.
    expect(await listTags("team/app", connection)).toEqual(["v1", "v2"])
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // repositoryExists() must bypass cache.
    expect(await repositoryExists("team/app")).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(4)

    // Deletion path listRepositories(admin, conn, true, "team") must bypass cache.
    const deletionList = await listRepositories(admin, connection, true, "team")
    expect(deletionList[0].tags).toEqual(["v1", "v2"])
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it("invalidates targeted repository caches and prevents in-flight stale fetches from poisoning cache", async () => {
    const repoRows: RepoRow[] = [
      {
        name: "team/a",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        name: "team/b",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]
    const { connection } = makeConnection(repoRows, [])

    let releaseFirstA!: () => void
    const firstAGate = new Promise<void>((resolve) => {
      releaseFirstA = resolve
    })
    let aFetchCount = 0
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog"))
        return new Response(
          JSON.stringify({ repositories: ["team/a", "team/b"] }),
        )
      if (url.includes("/v2/team/a/tags/list")) {
        aFetchCount++
        if (aFetchCount === 1) {
          await firstAGate
          return new Response(JSON.stringify({ tags: ["stale"] }))
        }
        return new Response(JSON.stringify({ tags: ["fresh"] }))
      }
      if (url.includes("/v2/team/b/tags/list"))
        return new Response(JSON.stringify({ tags: ["b1"] }))
      return new Response(null, { status: 404 })
    })

    const staleRequest = listRepositories(null, connection)
    // Wait until the first team/a fetch is in flight.
    await vi.waitFor(() => expect(aFetchCount).toBe(1))

    // Invalidate team/a mid-flight (simulating push webhook).
    invalidateRegistryCatalogCache("team/a")
    const freshRequest = listRepositories(null, connection)

    // Release the stale fetch after fresh fetch starts.
    releaseFirstA()
    await staleRequest
    const freshResult = await freshRequest
    expect(freshResult.find((r) => r.name === "team/a")?.tags).toEqual([
      "fresh",
    ])

    // Cache must hold "fresh", not "stale", and team/b was not re-fetched unnecessarily.
    const cachedResult = await listRepositories(null, connection)
    expect(cachedResult.find((r) => r.name === "team/a")?.tags).toEqual([
      "fresh",
    ])
  })

  it("invalidates repository cache when deleteManifest succeeds", async () => {
    const repoRows: RepoRow[] = [
      {
        name: "team/app",
        description: "",
        visibility: "public",
        updatedAt: new Date(),
        deletedAt: null,
      },
    ]
    const { connection } = makeConnection(repoRows, [])

    let tags = ["v1", "v2"]
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        tags = ["v2"]
        return new Response(null, { status: 202 })
      }
      if (url.includes("/v2/_catalog"))
        return new Response(JSON.stringify({ repositories: ["team/app"] }))
      if (url.includes("/v2/team/app/tags/list"))
        return new Response(JSON.stringify({ tags }))
      return new Response(null, { status: 404 })
    })

    expect((await listRepositories(null, connection))[0].tags).toEqual([
      "v1",
      "v2",
    ])
    await deleteManifest("team/app", `sha256:${"a".repeat(64)}`)
    expect((await listRepositories(null, connection))[0].tags).toEqual(["v2"])
  })
})
