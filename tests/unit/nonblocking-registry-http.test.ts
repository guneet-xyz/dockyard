import { beforeEach, describe, expect, it, vi } from "vitest"

import type { DatabaseExecutor } from "@/lib/db"
import { projects, repositories } from "@/lib/db/schema"
import type { SessionUser } from "@/lib/types"

const maintainer: SessionUser = {
  id: "u-1",
  username: "maintainer",
  name: "Maintainer",
  role: "maintainer",
  enabled: true,
}

const mocks = vi.hoisted(() => ({
  txActive: false,
  txEvents: [] as string[],
  audit: vi.fn(),
  requireUser: vi.fn(),
  invalidateCatalog: vi.fn(),
  invalidatePopular: vi.fn(),
  deleteManifest: vi.fn(),
  readableRepository: vi.fn(),
  repositoryMetadata: vi.fn(),
  repositoryExists: vi.fn(),
  readableProject: vi.fn(),
  projectMetadata: vi.fn(),
  txFactory: null as (() => unknown) | null,
}))

vi.mock("@/lib/auth", () => ({
  audit: mocks.audit,
  requireUser: mocks.requireUser,
  currentUser: vi.fn(),
}))
vi.mock("@/lib/resource-locks", () => ({
  withImageResource: async (
    name: string,
    callback: (tx: unknown) => Promise<unknown>,
    write = true,
  ) => {
    mocks.txActive = true
    mocks.txEvents.push(`begin:image:${name}:${write ? "w" : "r"}`)
    try {
      const tx = mocks.txFactory ? mocks.txFactory() : {}
      return await callback(tx)
    } finally {
      mocks.txEvents.push(`commit:image:${name}`)
      mocks.txActive = false
    }
  },
  withProjectResource: async (
    name: string,
    callback: (tx: unknown) => Promise<unknown>,
    write = true,
  ) => {
    mocks.txActive = true
    mocks.txEvents.push(`begin:project:${name}:${write ? "w" : "r"}`)
    try {
      const tx = mocks.txFactory ? mocks.txFactory() : {}
      return await callback(tx)
    } finally {
      mocks.txEvents.push(`commit:project:${name}`)
      mocks.txActive = false
    }
  },
}))
vi.mock("@/lib/popular", () => ({
  invalidatePopularCache: mocks.invalidatePopular,
}))
vi.mock("@/lib/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/registry")>()
  return {
    ...actual,
    deleteManifest: mocks.deleteManifest,
    invalidateRegistryCatalogCache: mocks.invalidateCatalog,
    readableRepository: mocks.readableRepository,
    repositoryExists: mocks.repositoryExists,
    repositoryMetadata: mocks.repositoryMetadata,
  }
})
vi.mock("@/lib/projects", () => ({
  listProjects: vi.fn(),
  projectMetadata: mocks.projectMetadata,
  readableProject: mocks.readableProject,
}))
vi.mock("@/lib/resource-deletion", () => ({
  deleteImageRepository: vi.fn(),
  deleteProject: vi.fn(),
}))

const { POST: createProject } = await import("@/app/api/projects/route")
const { PATCH: updateProject } = await import("@/app/api/projects/[name]/route")
const { POST: createRepo } = await import("@/app/api/repositories/route")
const { PATCH: updateRepo, DELETE: deleteRepo } =
  await import("@/app/api/repositories/[...name]/route")
const { changeLogo } = await import("@/lib/logos")

function sameOriginRequest(path: string, method: string, body?: unknown) {
  return new Request(`http://localhost:3000${path}`, {
    method,
    headers: {
      origin: "http://localhost:3000",
      "content-type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

function makeSimpleTx(options?: {
  projectRow?: Record<string, unknown>
  repoRow?: Record<string, unknown>
}) {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === projects)
              return options?.projectRow ? [options.projectRow] : []
            if (table === repositories)
              return options?.repoRow ? [options.repoRow] : []
            return [{ enabled: true, role: "maintainer" }]
          },
        }),
      }),
    }),
    insert: () => ({
      values: () => {
        const result = Promise.resolve([])
        return Object.assign(result, {
          onConflictDoNothing: async () => [],
          onConflictDoUpdate: () =>
            Object.assign(Promise.resolve([]), {
              returning: async () => [],
            }),
        })
      },
    }),
    delete: () => ({
      where: async () => [],
    }),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.txActive = false
  mocks.txEvents.length = 0
  mocks.txFactory = () => makeSimpleTx()
  mocks.requireUser.mockResolvedValue(maintainer)
  mocks.audit.mockResolvedValue(undefined)
})

describe("zero Distribution HTTP inside transactions across non-deletion routes", () => {
  it("changeLogo probes unconfigured project and image outside any transaction", async () => {
    mocks.projectMetadata
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
    mocks.readableProject.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      mocks.txEvents.push("http:readableProject")
      return {
        project: {
          name: "team",
          description: "",
          visibility: "public" as const,
        },
        images: [],
      }
    })

    const projRes = await changeLogo("project", "team", maintainer, null)
    expect(projRes).toEqual({ ok: true, logoUrl: null })
    expect(mocks.txEvents).toEqual([
      "begin:project:team:w",
      "commit:project:team",
      "http:readableProject",
      "begin:project:team:w",
      "commit:project:team",
    ])
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)

    mocks.txEvents.length = 0
    mocks.repositoryMetadata.mockResolvedValue({
      name: "team/app",
      configured: false,
      deleted: false,
      deleting: false,
      deletingAt: null,
      description: "",
      visibility: "public",
    })
    mocks.repositoryExists.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      mocks.txEvents.push("http:repositoryExists")
      return true
    })

    const imgRes = await changeLogo("image", "team/app", maintainer, null)
    expect(imgRes).toEqual({ ok: true, logoUrl: null })
    expect(mocks.txEvents).toEqual([
      "begin:image:team/app:w",
      "commit:image:team/app",
      "http:repositoryExists",
      "begin:image:team/app:w",
      "commit:image:team/app",
    ])
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(2)
  })

  it("PATCH /api/projects/[name] skips HTTP for configured projects and probes outside tx for unconfigured ones", async () => {
    mocks.projectMetadata.mockResolvedValueOnce({
      name: "team",
      description: "",
      visibility: "public",
      deletedAt: null,
      deletingAt: null,
    })
    const configuredRes = await updateProject(
      sameOriginRequest("/api/projects/team", "PATCH", {
        description: "Updated",
      }),
      { params: Promise.resolve({ name: "team" }) },
    )
    expect(configuredRes.status).toBe(200)
    expect(mocks.readableProject).not.toHaveBeenCalled()
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)

    mocks.txEvents.length = 0
    mocks.projectMetadata
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
    mocks.readableProject.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      mocks.txEvents.push("http:readableProject")
      return {
        project: {
          name: "discovered",
          description: "",
          visibility: "public" as const,
        },
        images: [],
      }
    })
    const unconfiguredRes = await updateProject(
      sameOriginRequest("/api/projects/discovered", "PATCH", {
        visibility: "private",
      }),
      { params: Promise.resolve({ name: "discovered" }) },
    )
    expect(unconfiguredRes.status).toBe(200)
    expect(mocks.txEvents).toEqual([
      "begin:project:discovered:w",
      "commit:project:discovered",
      "http:readableProject",
      "begin:project:discovered:w",
      "commit:project:discovered",
    ])
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(2)
  })

  it("DELETE /api/repositories/[...name] single digest runs deleteManifest outside any transaction", async () => {
    const digest = `sha256:${"a".repeat(64)}`
    mocks.readableRepository.mockResolvedValueOnce({
      name: "team/app",
      visibility: "public",
      deleted: false,
      deleting: false,
      deletingAt: null,
    })
    mocks.deleteManifest.mockImplementation(async () => {
      expect(mocks.txActive).toBe(false)
      mocks.txEvents.push("http:deleteManifest")
    })
    const res = await deleteRepo(
      sameOriginRequest("/api/repositories/team/app", "DELETE", { digest }),
      { params: Promise.resolve({ name: ["team", "app"] }) },
    )
    expect(res.status).toBe(200)
    expect(mocks.txEvents).toEqual([
      "begin:image:team/app:r",
      "commit:image:team/app",
      "http:deleteManifest",
    ])
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/app")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
    expect(mocks.audit).toHaveBeenCalledWith(
      "maintainer",
      "image.delete",
      "team/app",
      { digest },
    )
  })
})

describe("concurrent mutations rejected with 409 while deletingAt is active", () => {
  const now = new Date()

  it("rejects POST /api/projects when deletingAt is set", async () => {
    mocks.txFactory = () =>
      makeSimpleTx({ projectRow: { deletingAt: now, deletedAt: null } })
    const res = await createProject(
      sameOriginRequest("/api/projects", "POST", {
        name: "team",
        visibility: "public",
      }),
    )
    expect(res.status).toBe(409)
  })

  it("rejects PATCH /api/projects/[name] when deletingAt is set", async () => {
    mocks.projectMetadata.mockResolvedValueOnce({
      name: "team",
      visibility: "public",
      deletedAt: null,
      deletingAt: now,
    })
    const res = await updateProject(
      sameOriginRequest("/api/projects/team", "PATCH", {
        description: "Blocked",
      }),
      { params: Promise.resolve({ name: "team" }) },
    )
    expect(res.status).toBe(409)
  })

  it("rejects POST /api/repositories when repository or parent project has deletingAt set", async () => {
    mocks.txFactory = () =>
      makeSimpleTx({ repoRow: { deletingAt: now, deletedAt: null } })
    const repoRes = await createRepo(
      sameOriginRequest("/api/repositories", "POST", {
        name: "team/app",
        visibility: "public",
      }),
    )
    expect(repoRes.status).toBe(409)

    mocks.txFactory = () =>
      makeSimpleTx({
        projectRow: { deletingAt: now, deletedAt: null, visibility: "public" },
      })
    const projectRes = await createRepo(
      sameOriginRequest("/api/repositories", "POST", {
        name: "team/new",
        visibility: "public",
      }),
    )
    expect(projectRes.status).toBe(409)
  })

  it("rejects PATCH and single-digest DELETE on /api/repositories/[...name] when deletingAt is set", async () => {
    mocks.readableRepository.mockResolvedValue({
      name: "team/app",
      visibility: "public",
      projectVisibility: "public",
      deleted: false,
      deleting: true,
      deletingAt: now,
    })
    const patchRes = await updateRepo(
      sameOriginRequest("/api/repositories/team/app", "PATCH", {
        description: "Blocked",
      }),
      { params: Promise.resolve({ name: ["team", "app"] }) },
    )
    expect(patchRes.status).toBe(409)

    const delRes = await deleteRepo(
      sameOriginRequest("/api/repositories/team/app", "DELETE", {
        digest: `sha256:${"b".repeat(64)}`,
      }),
      { params: Promise.resolve({ name: ["team", "app"] }) },
    )
    expect(delRes.status).toBe(409)
    expect(mocks.deleteManifest).not.toHaveBeenCalled()
  })

  it("rejects changeLogo for projects and images when deletingAt is set", async () => {
    mocks.projectMetadata.mockResolvedValueOnce({
      name: "team",
      visibility: "public",
      deletedAt: null,
      deletingAt: now,
    })
    await expect(
      changeLogo("project", "team", maintainer, null),
    ).rejects.toMatchObject({ status: 409 })

    mocks.repositoryMetadata.mockResolvedValueOnce({
      name: "team/app",
      configured: true,
      deleted: false,
      deleting: true,
      deletingAt: now,
      description: "",
      visibility: "public",
    })
    await expect(
      changeLogo("image", "team/app", maintainer, null),
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe("repositoryMetadata exposes deletingAt from repository and parent project", () => {
  it("propagates deletingAt and deleting from either repository or parent project row", async () => {
    const actual =
      await vi.importActual<typeof import("@/lib/registry")>("@/lib/registry")
    const repoDeletingAt = new Date("2026-12-15T12:00:00Z")
    const projDeletingAt = new Date("2026-12-15T12:05:00Z")
    const makeConn = (
      repoRow: Record<string, unknown> | undefined,
      projRow: Record<string, unknown> | undefined,
    ) =>
      ({
        select: () => ({
          from: (table: unknown) => ({
            where: () => ({
              limit: async () => {
                if (table === repositories) return repoRow ? [repoRow] : []
                if (table === projects) return projRow ? [projRow] : []
                return []
              },
            }),
          }),
        }),
      }) as unknown as DatabaseExecutor

    const repoOnly = await actual.repositoryMetadata(
      "team/app",
      makeConn(
        {
          name: "team/app",
          visibility: "private",
          description: "",
          deletedAt: null,
          deletingAt: repoDeletingAt,
          updatedAt: repoDeletingAt,
        },
        undefined,
      ),
    )
    expect(repoOnly.deleting).toBe(true)
    expect(repoOnly.deletingAt).toEqual(repoDeletingAt)

    const projOnly = await actual.repositoryMetadata(
      "team/app",
      makeConn(undefined, {
        name: "team",
        visibility: "private",
        description: "",
        deletedAt: null,
        deletingAt: projDeletingAt,
        updatedAt: projDeletingAt,
      }),
    )
    expect(projOnly.deleting).toBe(true)
    expect(projOnly.deletingAt).toEqual(projDeletingAt)

    const both = await actual.repositoryMetadata(
      "team/app",
      makeConn(
        {
          name: "team/app",
          visibility: "private",
          description: "",
          deletedAt: null,
          deletingAt: repoDeletingAt,
          updatedAt: repoDeletingAt,
        },
        {
          name: "team",
          visibility: "private",
          description: "",
          deletedAt: null,
          deletingAt: projDeletingAt,
          updatedAt: projDeletingAt,
        },
      ),
    )
    expect(both.deleting).toBe(true)
    expect(both.deletingAt).toEqual(projDeletingAt)
  })
})
