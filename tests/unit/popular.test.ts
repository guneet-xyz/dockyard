import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { projects as projectTable, repositories } from "@/lib/db/schema"
import { repositoryIdentity } from "@/lib/image-names"
import type { Project, Repository } from "@/lib/types"

const mocks = vi.hoisted(() => ({
  dbSelect: vi.fn(),
  logoReferences: vi.fn(),
  pullTotals: vi.fn(),
  serviceRegistryToken: vi.fn(),
  serviceRepositoryPullTokens: vi.fn(),
}))

vi.mock("@/lib/db", () => ({
  db: () => ({ select: mocks.dbSelect }),
}))
vi.mock("@/lib/logo-references", () => ({
  logoReferences: mocks.logoReferences,
}))
vi.mock("@/lib/pull-counts", () => ({
  repositoryPullTotals: mocks.pullTotals,
}))
vi.mock("@/lib/registry-token", () => ({
  serviceRegistryToken: mocks.serviceRegistryToken,
  serviceRepositoryPullTokens: mocks.serviceRepositoryPullTokens,
}))

const {
  invalidatePopularCache,
  POPULAR_CACHE_TTL_MS,
  popularPublic,
  rankPopular,
} = await import("@/lib/popular")
const { summarizeProjects } = await import("@/lib/projects")
const { invalidateRegistryCatalogCache } = await import("@/lib/registry")

function image(
  name: string,
  pullCount: number,
  tagCount = 1,
  visibility: Repository["visibility"] = "public",
): Repository {
  return {
    name,
    ...repositoryIdentity(name),
    visibility,
    projectVisibility: null,
    description: "",
    logoUrl: null,
    updatedAt: null,
    tagCount,
    pullCount,
    tags: [],
  }
}

function project(
  name: string,
  pullCount: number,
  imageCount = 1,
  visibility: Project["visibility"] = "public",
): Project {
  return {
    name,
    description: "",
    logoUrl: null,
    visibility,
    imageCount,
    tagCount: imageCount,
    pullCount,
    updatedAt: null,
  }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  invalidatePopularCache()
  invalidateRegistryCatalogCache()
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-12-15T12:00:00Z"))
  mocks.serviceRegistryToken.mockResolvedValue("catalog-token")
  mocks.serviceRepositoryPullTokens.mockImplementation(
    async (names: string[]) => new Map(names.map((name) => [name, "pull-jwt"])),
  )
  mocks.pullTotals.mockResolvedValue(new Map([["team/api", 9]]))
  mocks.logoReferences.mockResolvedValue(
    new Map([
      ["project:team", "/api/logos?kind=project&name=team&v=1"],
      ["image:team/api", "/api/logos?kind=image&name=team%2Fapi&v=1"],
    ]),
  )
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  invalidatePopularCache()
  invalidateRegistryCatalogCache()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("popular public projects and images", () => {
  it("ranks by pulls, then tags, then name", () => {
    const ranked = rankPopular(
      [project("beta", 5), project("alpha", 5), project("gamma", 20)],
      [
        image("a/low", 1),
        image("a/tie-b", 7, 1),
        image("a/tie-a", 7, 1),
        image("a/tags", 7, 3),
      ],
    )
    expect(ranked.projects.map((entry) => entry.name)).toEqual([
      "gamma",
      "alpha",
      "beta",
    ])
    expect(ranked.images.map((entry) => entry.name)).toEqual([
      "a/tags",
      "a/tie-a",
      "a/tie-b",
      "a/low",
    ])
  })

  it("excludes private, empty, and never-pushed entries", () => {
    const ranked = rankPopular(
      [
        project("secret", 99, 1, "private"),
        project("empty", 0, 0),
        project("open", 1),
      ],
      [
        image("secret/app", 99, 1, "private"),
        image("open/reserved", 50, 0),
        image("open/app", 1),
      ],
    )
    expect(ranked.projects.map((entry) => entry.name)).toEqual(["open"])
    expect(ranked.images.map((entry) => entry.name)).toEqual(["open/app"])
    expect(ranked).toMatchObject({
      publicProjectCount: 1,
      publicImageCount: 1,
      publicPullCount: 1,
    })
  })

  it("limits each list while counting every public entry", () => {
    const images = Array.from({ length: 12 }, (_, i) =>
      image(`team/app-${i}`, i),
    )
    const ranked = rankPopular([], images, { projects: 2, images: 3 })
    expect(ranked.images.map((entry) => entry.pullCount)).toEqual([11, 10, 9])
    expect(ranked.publicImageCount).toBe(12)
    expect(ranked.publicPullCount).toBe(66)
  })

  it("aggregates only publicly visible image pulls into project totals", () => {
    const rows = [
      {
        name: "team",
        description: "",
        visibility: "public" as const,
        updatedAt: new Date(0),
      },
    ]
    const [summary] = summarizeProjects(
      rows,
      [image("team/api", 4), image("team/web", 6)],
      null,
    )
    expect(summary.pullCount).toBe(10)
    expect(rankPopular([summary], []).projects[0].pullCount).toBe(10)
  })
})

describe("popularPublic caching, coalescing, and query deduplication", () => {
  it("queries projects and logoReferences once, caches within TTL, and coalesces concurrent callers", async () => {
    let projectQueries = 0
    let repoQueries = 0
    const repoRows = [
      {
        name: "team/api",
        description: "Public API",
        visibility: "public" as const,
        updatedAt: new Date("2026-12-15T11:00:00Z"),
        deletedAt: null,
      },
      {
        name: "team/secret",
        description: "Hidden",
        visibility: "private" as const,
        updatedAt: new Date("2026-12-15T11:00:00Z"),
        deletedAt: null,
      },
    ]
    const projectRows = [
      {
        name: "team",
        description: "Team project",
        visibility: "public" as const,
        updatedAt: new Date("2026-12-15T11:00:00Z"),
        deletedAt: null,
      },
    ]
    mocks.dbSelect.mockImplementation(() => ({
      from: (table: unknown) => {
        if (table === projectTable) {
          projectQueries++
          return Promise.resolve(projectRows)
        }
        if (table === repositories) {
          repoQueries++
          return Promise.resolve(repoRows)
        }
        return Promise.resolve([])
      },
    }))
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog"))
        return new Response(
          JSON.stringify({ repositories: ["team/api", "team/secret"] }),
        )
      if (url.includes("/v2/team/api/tags/list"))
        return new Response(JSON.stringify({ tags: ["latest", "v1"] }))
      return new Response(null, { status: 404 })
    })

    // 4 concurrent callers coalesce into 1 execution.
    const results = await Promise.all([
      popularPublic(),
      popularPublic(),
      popularPublic(),
      popularPublic(),
    ])
    expect(projectQueries).toBe(1)
    expect(repoQueries).toBe(1)
    expect(mocks.logoReferences).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(results[0].images.map((entry) => entry.name)).toEqual(["team/api"])
    expect(results[0].projects[0]).toMatchObject({
      name: "team",
      logoUrl: "/api/logos?kind=project&name=team&v=1",
      pullCount: 9,
      tagCount: 2,
    })

    // Cached repeat call triggers zero DB or Distribution work.
    await popularPublic()
    expect(projectQueries).toBe(1)
    expect(mocks.logoReferences).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Explicit invalidation refreshes immediately.
    mocks.pullTotals.mockResolvedValueOnce(new Map([["team/api", 15]]))
    invalidatePopularCache()
    const refreshed = await popularPublic()
    expect(refreshed.publicPullCount).toBe(15)
    expect(projectQueries).toBe(2)
    expect(mocks.logoReferences).toHaveBeenCalledTimes(2)

    // Expiration after TTL also refreshes.
    vi.setSystemTime(Date.now() + POPULAR_CACHE_TTL_MS + 1)
    await popularPublic()
    expect(projectQueries).toBe(3)
  })

  it("does not cache stale in-flight results or coalesce onto them after invalidatePopularCache()", async () => {
    let visibility: "public" | "private" = "public"
    let releaseFirstDb!: () => void
    const firstDbGate = new Promise<void>((resolve) => {
      releaseFirstDb = resolve
    })
    let repoQueryCount = 0

    mocks.dbSelect.mockImplementation(() => ({
      from: (table: unknown) => {
        if (table === projectTable) {
          return Promise.resolve([
            {
              name: "team",
              description: "Team project",
              visibility: "public" as const,
              updatedAt: new Date("2026-12-15T11:00:00Z"),
              deletedAt: null,
            },
          ])
        }
        if (table === repositories) {
          repoQueryCount++
          const snapshotVisibility = visibility
          if (repoQueryCount === 1) {
            return firstDbGate.then(() => [
              {
                name: "team/api",
                description: "Public API",
                visibility: snapshotVisibility,
                updatedAt: new Date("2026-12-15T11:00:00Z"),
                deletedAt: null,
              },
            ])
          }
          return Promise.resolve([
            {
              name: "team/api",
              description: "Public API",
              visibility: snapshotVisibility,
              updatedAt: new Date("2026-12-15T11:00:00Z"),
              deletedAt: null,
            },
          ])
        }
        return Promise.resolve([])
      },
    }))
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/v2/_catalog"))
        return new Response(JSON.stringify({ repositories: ["team/api"] }))
      if (url.includes("/v2/team/api/tags/list"))
        return new Response(JSON.stringify({ tags: ["latest"] }))
      return new Response(null, { status: 404 })
    })

    // Start an anonymous popularPublic() call while team/api is still public.
    const staleInFlight = popularPublic()
    await vi.waitFor(() => expect(repoQueryCount).toBe(1))

    // Maintainer flips team/api to private and invalidates the popular cache mid-flight.
    visibility = "private"
    invalidatePopularCache()

    // Post-invalidation caller must NOT coalesce onto the stale promise.
    const freshCall = popularPublic()
    await vi.waitFor(() => expect(repoQueryCount).toBe(2))

    // Resolve the stale in-flight call AFTER the fresh call has started/finished.
    const freshResult = await freshCall
    expect(freshResult.images).toEqual([])
    expect(freshResult.publicImageCount).toBe(0)

    releaseFirstDb()
    const staleResult = await staleInFlight
    expect(staleResult.images.map((entry) => entry.name)).toEqual(["team/api"])

    // The cache must retain the fresh private-excluded result, never the stale one.
    const cached = await popularPublic()
    expect(cached.images).toEqual([])
    expect(cached.publicImageCount).toBe(0)
    expect(repoQueryCount).toBe(2)
  })
})
