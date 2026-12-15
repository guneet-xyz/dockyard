import { PgDialect } from "drizzle-orm/pg-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DatabaseExecutor } from "@/lib/db"
import {
  auditEvents,
  projects,
  repositories,
  resourceLogos,
} from "@/lib/db/schema"
import { DELETION_LEASE_MS } from "@/lib/deletion-state"
import { HttpError } from "@/lib/http"
import {
  deleteImageRepository,
  deleteProject,
  deleteTaggedManifests,
} from "@/lib/resource-deletion"
import type { SessionUser } from "@/lib/types"

const dialect = new PgDialect()

const mocks = vi.hoisted(() => ({
  txActive: false,
  txCount: 0,
  tags: vi.fn(),
  request: vi.fn(),
  deleteManifest: vi.fn(),
  listRepositories: vi.fn(),
  metadata: vi.fn(),
  repositoryExists: vi.fn(),
  invalidateCatalog: vi.fn(),
  invalidatePopular: vi.fn(),
  transaction: vi.fn(),
  failureAudit: vi.fn(),
}))

vi.mock("@/lib/db", () => ({
  db: () => ({
    transaction: mocks.transaction,
    insert: () => ({ values: mocks.failureAudit }),
  }),
}))
vi.mock("@/lib/popular", () => ({
  invalidatePopularCache: mocks.invalidatePopular,
}))
vi.mock("@/lib/registry", () => ({
  listTags: mocks.tags,
  registryRequest: mocks.request,
  deleteManifest: mocks.deleteManifest,
  invalidateRegistryCatalogCache: mocks.invalidateCatalog,
  repositoryPath: (name: string) => name,
  repositoryMetadata: mocks.metadata,
  repositoryExists: mocks.repositoryExists,
  listRepositories: mocks.listRepositories,
}))

const connection = {} as DatabaseExecutor
const first = `sha256:${"a".repeat(64)}`
const second = `sha256:${"b".repeat(64)}`
const actor: SessionUser = {
  id: "owner",
  username: "maintainer",
  name: "Maintainer",
  role: "maintainer",
  enabled: true,
}

type FakeProjectRow = {
  name: string
  description: string
  visibility: "public" | "private"
  deletedAt: Date | null
  deletingAt: Date | null
  updatedAt: Date
}
type FakeRepoRow = {
  name: string
  description: string
  visibility: "public" | "private"
  deletedAt: Date | null
  deletingAt: Date | null
  updatedAt: Date
}

function toTimestamp(value: unknown): number | null {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") return new Date(value).getTime()
  return null
}

function matchesCondition(
  row: { name: string; deletingAt: Date | null },
  condition: unknown,
) {
  const { sql, params } = dialect.sqlToQuery(condition as never)
  let paramIdx = 0
  if (sql.includes('"name" =')) {
    const expectedName = params[paramIdx++]
    if (row.name !== expectedName) return false
  }
  if (sql.includes('"deleting_at" is not null')) {
    if (!row.deletingAt) return false
  }
  if (sql.includes('"deleting_at" =')) {
    const expectedTime = toTimestamp(params[paramIdx++])
    if (
      !row.deletingAt ||
      expectedTime === null ||
      row.deletingAt.getTime() !== expectedTime
    )
      return false
  }
  return true
}

function createFakeStore(initial?: {
  projects?: FakeProjectRow[]
  repositories?: FakeRepoRow[]
}) {
  const projectMap = new Map<string, FakeProjectRow>(
    (initial?.projects ?? []).map((row) => [row.name, { ...row }]),
  )
  const repoMap = new Map<string, FakeRepoRow>(
    (initial?.repositories ?? []).map((row) => [row.name, { ...row }]),
  )
  const audits: Record<string, unknown>[] = []
  const deletedLogos: unknown[] = []

  const makeTx = () => ({
    execute: vi.fn().mockResolvedValue([]),
    select: () => ({
      from: (table: unknown) => {
        const allRows = () => {
          if (table === projects) return [...projectMap.values()]
          if (table === repositories) return [...repoMap.values()]
          return []
        }
        return Object.assign(Promise.resolve(allRows()), {
          where: (condition: unknown) => {
            const matched = allRows().filter((row) =>
              matchesCondition(row, condition),
            )
            return Object.assign(Promise.resolve(matched), {
              limit: async (n: number) => matched.slice(0, n),
            })
          },
        })
      },
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        if (table === auditEvents) {
          audits.push(values)
          return Promise.resolve([])
        }
        return {
          onConflictDoUpdate: async ({
            set,
          }: {
            set: Record<string, unknown>
          }) => {
            const name = values.name as string
            if (table === projects) {
              const existing = projectMap.get(name)
              if (existing) {
                Object.assign(existing, set)
              } else {
                projectMap.set(name, {
                  name,
                  description: (values.description as string) ?? "",
                  visibility:
                    (values.visibility as "public" | "private") ?? "public",
                  deletedAt: (values.deletedAt as Date | null) ?? null,
                  deletingAt: (values.deletingAt as Date | null) ?? null,
                  updatedAt: (values.updatedAt as Date) ?? new Date(),
                })
              }
            } else if (table === repositories) {
              const existing = repoMap.get(name)
              if (existing) {
                Object.assign(existing, set)
              } else {
                repoMap.set(name, {
                  name,
                  description: (values.description as string) ?? "",
                  visibility:
                    (values.visibility as "public" | "private") ?? "public",
                  deletedAt: (values.deletedAt as Date | null) ?? null,
                  deletingAt: (values.deletingAt as Date | null) ?? null,
                  updatedAt: (values.updatedAt as Date) ?? new Date(),
                })
              }
            }
          },
        }
      },
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async (condition: unknown) => {
          const map =
            table === projects
              ? projectMap
              : table === repositories
                ? repoMap
                : null
          if (!map) return
          for (const row of map.values()) {
            if (matchesCondition(row, condition)) Object.assign(row, values)
          }
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async () => {
        if (table === resourceLogos) deletedLogos.push(table)
      },
    }),
  })

  mocks.transaction.mockImplementation(
    async (callback: (tx: unknown) => Promise<unknown>) => {
      mocks.txCount++
      mocks.txActive = true
      try {
        return await callback(makeTx())
      } finally {
        mocks.txActive = false
      }
    },
  )

  mocks.metadata.mockImplementation(async (name: string) => {
    const repo = repoMap.get(name)
    const projectName = name.includes("/") ? name.split("/")[0] : null
    const project = projectName ? projectMap.get(projectName) : undefined
    const deletingAt =
      repo?.deletingAt && project?.deletingAt
        ? repo.deletingAt > project.deletingAt
          ? repo.deletingAt
          : project.deletingAt
        : (repo?.deletingAt ?? project?.deletingAt ?? null)
    return {
      name,
      projectName,
      imageName: projectName ? name.slice(projectName.length + 1) : name,
      legacy: false,
      configured: Boolean(repo),
      deleted: Boolean(repo?.deletedAt || project?.deletedAt),
      deleting: Boolean(deletingAt),
      deletingAt,
      projectVisibility: project?.visibility ?? null,
      visibility:
        project?.visibility === "private"
          ? "private"
          : (repo?.visibility ?? project?.visibility ?? "public"),
      description: repo?.description ?? "",
      updatedAt: repo?.updatedAt?.toISOString() ?? null,
    }
  })

  return { projectMap, repoMap, audits, deletedLogos }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.txActive = false
  mocks.txCount = 0
  mocks.tags.mockReset()
  mocks.request.mockReset()
  mocks.deleteManifest.mockReset()
  mocks.deleteManifest.mockResolvedValue(undefined)
  mocks.listRepositories.mockReset()
  mocks.metadata.mockReset()
  mocks.repositoryExists.mockReset()
  mocks.transaction.mockReset()
  mocks.failureAudit.mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
})

describe("delete every tagged manifest in an image", () => {
  it("deletes shared alias digests once and resolves the complete plan before deleting", async () => {
    mocks.tags
      .mockResolvedValueOnce(["latest", "1.0", "2.0"])
      .mockResolvedValueOnce([])
    mocks.request.mockImplementation(
      async (path: string) =>
        new Response(null, {
          headers: {
            "Docker-Content-Digest": path.endsWith("2.0") ? second : first,
          },
        }),
    )
    const removed = vi.fn()
    await deleteTaggedManifests("team/api", connection, removed)
    expect(mocks.request).toHaveBeenCalledTimes(3)
    expect(mocks.request).toHaveBeenCalledWith(
      "/v2/team/api/manifests/latest",
      "team/api",
      "HEAD",
    )
    expect(mocks.deleteManifest.mock.calls).toEqual([
      ["team/api", first],
      ["team/api", second],
    ])
    expect(removed).toHaveBeenCalledTimes(2)
    expect(Math.max(...mocks.request.mock.invocationCallOrder)).toBeLessThan(
      Math.min(...mocks.deleteManifest.mock.invocationCallOrder),
    )
  })
  it("refuses an invalid digest or a failed plan without deleting anything", async () => {
    mocks.tags.mockResolvedValue(["latest"])
    mocks.request.mockResolvedValue(
      new Response(null, {
        headers: { "Docker-Content-Digest": "../../wrong" },
      }),
    )
    await expect(
      deleteTaggedManifests("team/api", connection, vi.fn()),
    ).rejects.toThrow("invalid manifest digest")
    expect(mocks.deleteManifest).not.toHaveBeenCalled()
    mocks.request.mockRejectedValue(new HttpError(503, "Unavailable"))
    await expect(
      deleteTaggedManifests("team/api", connection, vi.fn()),
    ).rejects.toThrow("Unavailable")
    expect(mocks.deleteManifest).not.toHaveBeenCalled()
  })
  it("handles empty reserved images and already-removed tags/manifests idempotently", async () => {
    mocks.tags.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    await deleteTaggedManifests("team/empty", connection, vi.fn())
    expect(mocks.deleteManifest).not.toHaveBeenCalled()
    mocks.tags
      .mockResolvedValueOnce(["gone", "latest"])
      .mockResolvedValueOnce([])
    mocks.request.mockImplementation(async (path: string) => {
      if (path.endsWith("gone")) throw new HttpError(404, "Gone")
      return new Response(null, { headers: { "Docker-Content-Digest": first } })
    })
    mocks.deleteManifest.mockRejectedValue(new HttpError(404, "Gone"))
    const removed = vi.fn()
    await deleteTaggedManifests("team/api", connection, removed)
    expect(removed).not.toHaveBeenCalled()
  })
  it("detects pushes that race with deletion instead of claiming success", async () => {
    mocks.tags
      .mockResolvedValueOnce(["latest"])
      .mockResolvedValueOnce(["new-tag"])
    mocks.request.mockResolvedValue(
      new Response(null, { headers: { "Docker-Content-Digest": first } }),
    )
    await expect(
      deleteTaggedManifests("team/api", connection, vi.fn()),
    ).rejects.toThrow("New tags appeared")
  })
  it("does not hide a registry failure after a previous manifest was removed", async () => {
    mocks.tags.mockResolvedValueOnce(["one", "two"])
    mocks.request.mockImplementation(
      async (path: string) =>
        new Response(null, {
          headers: {
            "Docker-Content-Digest": path.endsWith("one") ? first : second,
          },
        }),
    )
    mocks.deleteManifest
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new HttpError(503, "Unavailable"))
    const removed = vi.fn()
    await expect(
      deleteTaggedManifests("team/api", connection, removed),
    ).rejects.toThrow("Unavailable")
    expect(removed).toHaveBeenCalledTimes(1)
  })
  it("rejects viewers and disabled actors before any privileged registry operation", async () => {
    const viewer: SessionUser = {
      id: "viewer",
      username: "viewer",
      name: "Viewer",
      role: "viewer",
      enabled: true,
    }
    await expect(deleteImageRepository("team/api", viewer)).rejects.toThrow(
      "Maintainer",
    )
    await expect(deleteProject("team", viewer)).rejects.toThrow("Maintainer")
    await expect(
      deleteProject("team", { ...viewer, role: "admin", enabled: false }),
    ).rejects.toThrow("Maintainer")
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.invalidateCatalog).not.toHaveBeenCalled()
    expect(mocks.invalidatePopular).not.toHaveBeenCalled()
  })
})

describe("two-phase non-blocking deletion", () => {
  it("runs zero Distribution HTTP calls inside any PostgreSQL transaction during deleteImageRepository", async () => {
    const { repoMap, audits, deletedLogos } = createFakeStore({
      repositories: [
        {
          name: "team/api",
          description: "Private image",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
    })
    mocks.tags.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      expect(repoMap.get("team/api")?.deletingAt).toBeInstanceOf(Date)
      return mocks.tags.mock.calls.length === 1 ? ["latest"] : []
    })
    mocks.request.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      return new Response(null, { headers: { "Docker-Content-Digest": first } })
    })
    mocks.deleteManifest.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
    })

    const result = await deleteImageRepository("team/api", actor)
    expect(result).toEqual({ ok: true, deletedManifests: 1 })
    expect(mocks.txCount).toBe(2) // Phase 1 + Phase 3
    expect(repoMap.get("team/api")).toMatchObject({
      visibility: "private",
      deletingAt: null,
    })
    expect(repoMap.get("team/api")?.deletedAt).toBeInstanceOf(Date)
    expect(deletedLogos).toHaveLength(1)
    expect(audits).toEqual([
      {
        actor: "maintainer",
        action: "repository.delete",
        target: "team/api",
        details: { deletedManifests: 1 },
      },
    ])
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/api")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("probes unconfigured images outside transactions and rejects missing ones with 404", async () => {
    createFakeStore()
    mocks.repositoryExists.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      return false
    })

    await expect(
      deleteImageRepository("team/missing", actor),
    ).rejects.toMatchObject({ status: 404 })
    expect(mocks.repositoryExists).toHaveBeenCalledWith("team/missing")
    expect(mocks.txCount).toBe(1)
  })

  it("runs zero Distribution HTTP calls inside any PostgreSQL transaction during deleteProject", async () => {
    const { projectMap, repoMap, audits } = createFakeStore({
      projects: [
        {
          name: "team",
          description: "Private project",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
    })
    let listCall = 0
    mocks.listRepositories.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      expect(projectMap.get("team")?.deletingAt).toBeInstanceOf(Date)
      listCall++
      return listCall === 1
        ? [{ name: "team/a", projectName: "team", tagCount: 1 }]
        : [{ name: "team/a", projectName: "team", tagCount: 0 }]
    })
    mocks.tags.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      return mocks.tags.mock.calls.length === 1 ? ["latest"] : []
    })
    mocks.request.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      return new Response(null, { headers: { "Docker-Content-Digest": first } })
    })
    mocks.deleteManifest.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
    })

    const result = await deleteProject("team", actor)
    expect(result).toEqual({ ok: true, deletedImages: 1, deletedManifests: 1 })
    expect(mocks.txCount).toBe(2) // Phase 1 + Phase 3
    expect(projectMap.get("team")).toMatchObject({
      visibility: "private",
      deletingAt: null,
    })
    expect(projectMap.get("team")?.deletedAt).toBeInstanceOf(Date)
    expect(repoMap.get("team/a")?.deletedAt).toBeInstanceOf(Date)
    expect(repoMap.get("team/a")?.deletingAt).toBeNull()
    expect(audits).toEqual([
      {
        actor: "maintainer",
        action: "project.delete",
        target: "team",
        details: { deletedImages: 1, deletedManifests: 1 },
      },
    ])
    expect(mocks.invalidateCatalog).toHaveBeenCalledTimes(1)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("retires child repository rows inserted by delayed webhooks during deleteProject Phase 2", async () => {
    const { projectMap, repoMap } = createFakeStore({
      projects: [
        {
          name: "team",
          description: "Private project",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
      repositories: [
        {
          name: "team-other/safe",
          description: "Sibling",
          visibility: "public",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
    })
    let listCall = 0
    mocks.listRepositories.mockImplementation(async () => {
      listCall++
      if (listCall === 2) {
        // Simulate a delayed push webhook inserting a child row right before Phase 3.
        repoMap.set("team/delayed-webhook", {
          name: "team/delayed-webhook",
          description: "",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(),
        })
      }
      return []
    })

    const result = await deleteProject("team", actor)
    expect(result).toEqual({ ok: true, deletedImages: 1, deletedManifests: 0 })
    expect(projectMap.get("team")?.deletedAt).toBeInstanceOf(Date)
    expect(repoMap.get("team/delayed-webhook")?.deletedAt).toBeInstanceOf(Date)
    expect(repoMap.get("team/delayed-webhook")?.deletingAt).toBeNull()
    // Prefix-sharing neighbor must never be retired.
    expect(repoMap.get("team-other/safe")?.deletedAt).toBeNull()
  })

  it("retains private project/image metadata, clears deletingAt, and audits on a partial project failure", async () => {
    const { projectMap, audits } = createFakeStore({
      projects: [
        {
          name: "team",
          description: "Private project",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
    })
    mocks.listRepositories.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      return [
        { name: "team/a", projectName: "team" },
        { name: "team/b", projectName: "team" },
      ]
    })
    mocks.tags
      .mockResolvedValueOnce(["latest"])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(["latest"])
    mocks.request.mockImplementation(async (path: string) => {
      expect(mocks.txActive).toBe(false)
      return new Response(null, {
        headers: {
          "Docker-Content-Digest": path.includes("team/a/") ? first : second,
        },
      })
    })
    mocks.deleteManifest
      .mockImplementationOnce(async () => {
        expect(mocks.txActive).toBe(false)
      })
      .mockImplementationOnce(async () => {
        expect(mocks.txActive).toBe(false)
        throw new HttpError(503, "Unavailable")
      })

    await expect(deleteProject("team", actor)).rejects.toThrow(
      "metadata and visibility were retained",
    )
    expect(projectMap.get("team")).toMatchObject({
      visibility: "private",
      deletedAt: null,
      deletingAt: null,
    })
    expect(audits).toEqual([
      {
        actor: "maintainer",
        action: "project.delete_failed",
        target: "team",
        details: { deletedManifests: 1 },
      },
    ])
    expect(mocks.invalidateCatalog).toHaveBeenCalledTimes(1)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("retains private image metadata, clears deletingAt, and audits on a partial image failure", async () => {
    const { repoMap, audits } = createFakeStore({
      repositories: [
        {
          name: "team/api",
          description: "Private image",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
    })
    mocks.tags.mockResolvedValueOnce(["one", "two"])
    mocks.request.mockImplementation(
      async (path: string) =>
        new Response(null, {
          headers: {
            "Docker-Content-Digest": path.endsWith("one") ? first : second,
          },
        }),
    )
    mocks.deleteManifest
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new HttpError(503, "Unavailable"))

    await expect(deleteImageRepository("team/api", actor)).rejects.toThrow(
      "metadata and visibility were retained",
    )
    expect(repoMap.get("team/api")).toMatchObject({
      visibility: "private",
      deletedAt: null,
      deletingAt: null,
    })
    expect(audits).toEqual([
      {
        actor: "maintainer",
        action: "repository.delete_failed",
        target: "team/api",
        details: { deletedManifests: 1 },
      },
    ])
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/api")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("rejects concurrent deletions with 409 while deletingAt is active", async () => {
    const activeDeletingAt = new Date()
    createFakeStore({
      projects: [
        {
          name: "team",
          description: "",
          visibility: "private",
          deletedAt: null,
          deletingAt: activeDeletingAt,
          updatedAt: activeDeletingAt,
        },
      ],
      repositories: [
        {
          name: "team/api",
          description: "",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: activeDeletingAt,
        },
      ],
    })

    await expect(deleteProject("team", actor)).rejects.toMatchObject({
      status: 409,
    })
    await expect(
      deleteImageRepository("team/api", actor),
    ).rejects.toMatchObject({ status: 409 })
    expect(mocks.request).not.toHaveBeenCalled()
    expect(mocks.listRepositories).not.toHaveBeenCalled()

    // A child image mid-deletion also blocks concurrent project deletion.
    createFakeStore({
      projects: [
        {
          name: "team",
          description: "",
          visibility: "public",
          deletedAt: null,
          deletingAt: null,
          updatedAt: activeDeletingAt,
        },
      ],
      repositories: [
        {
          name: "team/api",
          description: "",
          visibility: "public",
          deletedAt: null,
          deletingAt: activeDeletingAt,
          updatedAt: activeDeletingAt,
        },
      ],
    })
    await expect(deleteProject("team", actor)).rejects.toMatchObject({
      status: 409,
    })
  })

  it("recovers cleanly when deletingAt is stale past the crash-recovery lease", async () => {
    const staleAt = new Date(Date.now() - DELETION_LEASE_MS - 60_000)
    const { projectMap, repoMap } = createFakeStore({
      projects: [
        {
          name: "team",
          description: "",
          visibility: "private",
          deletedAt: null,
          deletingAt: staleAt,
          updatedAt: staleAt,
        },
      ],
      repositories: [
        {
          name: "other/api",
          description: "",
          visibility: "private",
          deletedAt: null,
          deletingAt: staleAt,
          updatedAt: staleAt,
        },
      ],
    })
    mocks.listRepositories.mockResolvedValue([])
    const projectResult = await deleteProject("team", actor)
    expect(projectResult).toEqual({
      ok: true,
      deletedImages: 0,
      deletedManifests: 0,
    })
    expect(projectMap.get("team")?.deletedAt).toBeInstanceOf(Date)
    expect(projectMap.get("team")?.deletingAt).toBeNull()

    mocks.tags.mockResolvedValue([])
    const repoResult = await deleteImageRepository("other/api", actor)
    expect(repoResult).toEqual({ ok: true, deletedManifests: 0 })
    expect(repoMap.get("other/api")?.deletedAt).toBeInstanceOf(Date)
    expect(repoMap.get("other/api")?.deletingAt).toBeNull()
  })
})

describe("strict Phase 3 lease ownership and handoff protection", () => {
  it.each([
    "reclaimed-by-active-worker-b",
    "worker-b-failed-and-cleared-lease",
    "worker-b-completed-and-recreated",
  ] as const)(
    "deleteProject refuses Phase 3 with 409 and preserves DB state when %s",
    async (scenario) => {
      const { projectMap, deletedLogos, audits } = createFakeStore({
        projects: [
          {
            name: "team",
            description: "Original",
            visibility: "private",
            deletedAt: null,
            deletingAt: null,
            updatedAt: new Date(0),
          },
        ],
      })
      const workerBLease = new Date(Date.now() + 60_000)
      mocks.listRepositories.mockImplementation(async () => {
        const row = projectMap.get("team")!
        if (scenario === "reclaimed-by-active-worker-b") {
          row.deletingAt = workerBLease
        } else if (scenario === "worker-b-failed-and-cleared-lease") {
          row.deletingAt = null
          row.deletedAt = null
        } else if (scenario === "worker-b-completed-and-recreated") {
          row.deletingAt = null
          row.deletedAt = null
          row.description = "Recreated project"
          row.visibility = "public"
        }
        return []
      })

      await expect(deleteProject("team", actor)).rejects.toMatchObject({
        status: 409,
      })
      expect(deletedLogos).toHaveLength(0)
      expect(audits).toHaveLength(0)
      const row = projectMap.get("team")!
      expect(row.deletedAt).toBeNull()
      if (scenario === "reclaimed-by-active-worker-b") {
        // Worker A's cleanup must NOT clear Worker B's lease.
        expect(row.deletingAt).toEqual(workerBLease)
      } else if (scenario === "worker-b-failed-and-cleared-lease") {
        expect(row.deletingAt).toBeNull()
        expect(row.visibility).toBe("private")
      } else {
        expect(row.deletingAt).toBeNull()
        expect(row.description).toBe("Recreated project")
        expect(row.visibility).toBe("public")
      }
    },
  )

  it("deleteProject refuses Phase 3 with 409 if a child image acquired a new deletingAt", async () => {
    const { projectMap, repoMap, deletedLogos } = createFakeStore({
      projects: [
        {
          name: "team",
          description: "",
          visibility: "private",
          deletedAt: null,
          deletingAt: null,
          updatedAt: new Date(0),
        },
      ],
    })
    mocks.listRepositories.mockImplementation(async () => {
      repoMap.set("team/child", {
        name: "team/child",
        description: "",
        visibility: "private",
        deletedAt: null,
        deletingAt: new Date(Date.now() + 1000),
        updatedAt: new Date(),
      })
      return []
    })

    await expect(deleteProject("team", actor)).rejects.toMatchObject({
      status: 409,
    })
    expect(deletedLogos).toHaveLength(0)
    expect(projectMap.get("team")?.deletedAt).toBeNull()
    expect(projectMap.get("team")?.deletingAt).toBeNull()
  })

  it.each([
    "reclaimed-by-active-worker-b",
    "worker-b-failed-and-cleared-lease",
    "worker-b-completed-and-recreated",
    "parent-project-started-deleting",
  ] as const)(
    "deleteImageRepository refuses Phase 3 with 409 and preserves DB state when %s",
    async (scenario) => {
      const { projectMap, repoMap, deletedLogos, audits } = createFakeStore({
        projects: [
          {
            name: "team",
            description: "",
            visibility: "private",
            deletedAt: null,
            deletingAt: null,
            updatedAt: new Date(0),
          },
        ],
        repositories: [
          {
            name: "team/api",
            description: "Original",
            visibility: "private",
            deletedAt: null,
            deletingAt: null,
            updatedAt: new Date(0),
          },
        ],
      })
      const workerBLease = new Date(Date.now() + 60_000)
      mocks.tags.mockImplementation(async () => {
        const repo = repoMap.get("team/api")!
        if (scenario === "reclaimed-by-active-worker-b") {
          repo.deletingAt = workerBLease
        } else if (scenario === "worker-b-failed-and-cleared-lease") {
          repo.deletingAt = null
          repo.deletedAt = null
        } else if (scenario === "worker-b-completed-and-recreated") {
          repo.deletingAt = null
          repo.deletedAt = null
          repo.description = "Recreated image"
        } else if (scenario === "parent-project-started-deleting") {
          projectMap.get("team")!.deletingAt = workerBLease
        }
        return []
      })

      await expect(
        deleteImageRepository("team/api", actor),
      ).rejects.toMatchObject({ status: 409 })
      expect(deletedLogos).toHaveLength(0)
      expect(audits).toHaveLength(0)
      const repo = repoMap.get("team/api")!
      expect(repo.deletedAt).toBeNull()
      if (scenario === "reclaimed-by-active-worker-b") {
        // Worker A's cleanup must NOT clear Worker B's lease.
        expect(repo.deletingAt).toEqual(workerBLease)
      } else if (scenario === "worker-b-completed-and-recreated") {
        expect(repo.deletingAt).toBeNull()
        expect(repo.description).toBe("Recreated image")
      } else if (scenario === "parent-project-started-deleting") {
        // Worker A cleared its own image lease, leaving parent project's lease intact.
        expect(repo.deletingAt).toBeNull()
        expect(projectMap.get("team")?.deletingAt).toEqual(workerBLease)
      } else {
        expect(repo.deletingAt).toBeNull()
      }
    },
  )
})
