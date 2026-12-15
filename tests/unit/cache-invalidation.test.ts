import { beforeEach, describe, expect, it, vi } from "vitest"

import type { SessionUser } from "@/lib/types"

const maintainer: SessionUser = {
  id: "u-1",
  username: "maintainer",
  name: "Maintainer",
  role: "maintainer",
  enabled: true,
}

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  requireUser: vi.fn(),
  currentUser: vi.fn(),
  withImageResource: vi.fn(),
  withProjectResource: vi.fn(),
  invalidateCatalog: vi.fn(),
  invalidatePopular: vi.fn(),
  deleteManifest: vi.fn(),
  readableRepository: vi.fn(),
  repositoryMetadata: vi.fn(),
  repositoryExists: vi.fn(),
  readableProject: vi.fn(),
  projectMetadata: vi.fn(),
  deleteImageRepository: vi.fn(),
  deleteProject: vi.fn(),
}))

vi.mock("@/lib/auth", () => ({
  audit: mocks.audit,
  requireUser: mocks.requireUser,
  currentUser: mocks.currentUser,
}))
vi.mock("@/lib/resource-locks", () => ({
  withImageResource: mocks.withImageResource,
  withProjectResource: mocks.withProjectResource,
}))
vi.mock("@/lib/popular", () => ({
  invalidatePopularCache: mocks.invalidatePopular,
}))
vi.mock("@/lib/registry", () => ({
  deleteManifest: mocks.deleteManifest,
  imageTag: vi.fn(),
  invalidateRegistryCatalogCache: mocks.invalidateCatalog,
  listRepositories: vi.fn(),
  listTags: vi.fn(),
  readableRepository: mocks.readableRepository,
  repositoryExists: mocks.repositoryExists,
  repositoryMetadata: mocks.repositoryMetadata,
  repositoryPath: (name: string) => name,
}))
vi.mock("@/lib/projects", () => ({
  listProjects: vi.fn(),
  projectMetadata: mocks.projectMetadata,
  readableProject: mocks.readableProject,
}))
vi.mock("@/lib/resource-deletion", () => ({
  deleteImageRepository: mocks.deleteImageRepository,
  deleteProject: mocks.deleteProject,
}))

const { POST: createRepo } = await import("@/app/api/repositories/route")
const { PATCH: updateRepo, DELETE: deleteRepo } =
  await import("@/app/api/repositories/[...name]/route")
const { POST: createProject } = await import("@/app/api/projects/route")
const { PATCH: updateProject } = await import("@/app/api/projects/[name]/route")
const { changeLogo } = await import("@/lib/logos")

beforeEach(() => {
  vi.resetAllMocks()
  mocks.requireUser.mockResolvedValue(maintainer)
  mocks.audit.mockResolvedValue(undefined)
})

function sameOriginRequest(path: string, method: string, body?: unknown) {
  const url = `http://localhost:3000${path}`
  return new Request(url, {
    method,
    headers: {
      origin: "http://localhost:3000",
      "content-type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

describe("mutation cache invalidation", () => {
  it("invalidates catalog and popular caches on POST /api/repositories", async () => {
    mocks.withImageResource.mockResolvedValueOnce({
      name: "team/app",
      visibility: "public",
    })
    const response = await createRepo(
      sameOriginRequest("/api/repositories", "POST", {
        name: "team/app",
        visibility: "public",
      }),
    )
    expect(response.status).toBe(201)
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/app")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("invalidates popular cache on PATCH /api/repositories/[...name]", async () => {
    mocks.withImageResource.mockResolvedValueOnce(undefined)
    const response = await updateRepo(
      sameOriginRequest("/api/repositories/team/app", "PATCH", {
        visibility: "private",
      }),
      { params: Promise.resolve({ name: ["team", "app"] }) },
    )
    expect(response.status).toBe(200)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("invalidates catalog and popular caches on digest DELETE /api/repositories/[...name]", async () => {
    mocks.withImageResource.mockResolvedValueOnce(undefined)
    const response = await deleteRepo(
      sameOriginRequest("/api/repositories/team/app", "DELETE", {
        digest: `sha256:${"a".repeat(64)}`,
      }),
      { params: Promise.resolve({ name: ["team", "app"] }) },
    )
    expect(response.status).toBe(200)
    expect(mocks.invalidateCatalog).toHaveBeenCalledWith("team/app")
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })

  it("invalidates popular cache on POST /api/projects and PATCH /api/projects/[name]", async () => {
    mocks.withProjectResource.mockResolvedValueOnce({
      name: "team",
      visibility: "public",
    })
    const created = await createProject(
      sameOriginRequest("/api/projects", "POST", {
        name: "team",
        visibility: "public",
      }),
    )
    expect(created.status).toBe(201)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)

    mocks.withProjectResource.mockResolvedValueOnce(undefined)
    const updated = await updateProject(
      sameOriginRequest("/api/projects/team", "PATCH", {
        description: "Updated notes",
      }),
      { params: Promise.resolve({ name: "team" }) },
    )
    expect(updated.status).toBe(200)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(2)
  })

  it("invalidates popular cache on changeLogo", async () => {
    mocks.withImageResource.mockResolvedValueOnce({
      ok: true,
      logoUrl: "/api/logos?kind=image&name=team%2Fapp&v=abc",
    })
    const result = await changeLogo("image", "team/app", maintainer, null)
    expect(result.ok).toBe(true)
    expect(mocks.invalidatePopular).toHaveBeenCalledTimes(1)
  })
})
