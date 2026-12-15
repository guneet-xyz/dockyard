import { beforeEach, describe, expect, it, vi } from "vitest"

import { GET } from "@/app/api/registry/token/route"

const mocks = vi.hoisted(() => ({
  active: false,
  events: [] as string[],
  lock: vi.fn(),
  sign: vi.fn(),
  metadata: vi.fn(),
  repositoryExists: vi.fn(),
  checkCredentials: vi.fn(),
}))
vi.mock("@/lib/db", () => ({
  db: () => ({
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      mocks.active = true
      mocks.events.push("begin")
      try {
        return await callback({ marker: "tx" })
      } finally {
        mocks.events.push("commit")
        mocks.active = false
      }
    },
  }),
}))
vi.mock("@/lib/auth", () => ({
  checkCredentials: (...args: unknown[]) => mocks.checkCredentials(...args),
}))
vi.mock("@/lib/access-keys", () => ({ authenticateAccessKey: vi.fn() }))
vi.mock("@/lib/resource-locks", () => ({ lockImageNamespace: mocks.lock }))
vi.mock("@/lib/registry", () => ({
  repositoryMetadata: mocks.metadata,
  repositoryExists: mocks.repositoryExists,
}))
vi.mock("@/lib/registry-token", () => ({
  signRegistryToken: mocks.sign,
  registryTokenExpiry: () => Math.floor(Date.now() / 1000) + 300,
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.active = false
  mocks.events.length = 0
  mocks.checkCredentials.mockResolvedValue({
    id: "owner",
    username: "maintainer",
    name: "Maintainer",
    role: "maintainer",
    enabled: true,
  })
  mocks.lock.mockImplementation(async (_tx, name, write) => {
    expect(mocks.active).toBe(true)
    expect(write).toBe(false)
    mocks.events.push(`lock:${name}`)
  })
  mocks.metadata.mockImplementation(async (name, tx) => {
    if (tx) expect(tx).toEqual({ marker: "tx" })
    mocks.events.push(`${tx ? "read" : "preread"}:${name}`)
    return {
      visibility: "public",
      configured: true,
      deleted: name.endsWith("gone"),
      deleting: false,
      deletingAt: null,
    }
  })
  mocks.repositoryExists.mockImplementation(async (name: string) => {
    expect(mocks.active).toBe(false)
    mocks.events.push(`http-exists:${name}`)
    return true
  })
  mocks.sign.mockImplementation(async () => {
    expect(mocks.active).toBe(true)
    mocks.events.push("sign")
    return "test-token"
  })
})

describe("token issuance coordinated with deletion", () => {
  it("locks every resource before reading and retains locks until signing finishes", async () => {
    const request = new Request(
      "http://localhost/api/registry/token?service=dockyard-registry&scope=repository:team/gone:pull,push&scope=repository:team/api:pull,push",
      {
        headers: {
          Authorization: `Basic ${Buffer.from("maintainer:dummy").toString("base64")}`,
          "X-Forwarded-For": "203.0.113.19",
        },
      },
    )
    const response = await GET(request)
    expect(response.status).toBe(200)
    expect(mocks.checkCredentials).toHaveBeenCalledWith(
      "maintainer",
      "dummy",
      "203.0.113.19",
    )
    expect(mocks.events).toEqual([
      "begin",
      "lock:team/api",
      "lock:team/gone",
      "read:team/gone",
      "read:team/api",
      "sign",
      "commit",
    ])
    expect(mocks.sign.mock.calls[0][1]).toEqual([
      { type: "repository", name: "team/gone", actions: [] },
      { type: "repository", name: "team/api", actions: ["pull", "push"] },
    ])
    expect(mocks.repositoryExists).not.toHaveBeenCalled()
  })

  it("denies all actions when deletingAt is set on a repository or its parent project", async () => {
    mocks.metadata.mockImplementation(async (name, tx) => {
      if (tx) expect(tx).toEqual({ marker: "tx" })
      const deletingAt =
        name === "team/retiring" || name === "retiring-proj/api"
          ? new Date()
          : null
      return {
        visibility: "public",
        configured: true,
        deleted: false,
        deleting: Boolean(deletingAt),
        deletingAt,
      }
    })
    const request = new Request(
      "http://localhost/api/registry/token?service=dockyard-registry&scope=repository:team/retiring:pull,push,delete&scope=repository:retiring-proj/api:pull,push&scope=repository:team/active:pull,push",
      {
        headers: {
          Authorization: `Basic ${Buffer.from("maintainer:dummy").toString("base64")}`,
        },
      },
    )
    const response = await GET(request)
    expect(response.status).toBe(200)
    expect(mocks.sign.mock.calls[0][1]).toEqual([
      { type: "repository", name: "team/retiring", actions: [] },
      { type: "repository", name: "retiring-proj/api", actions: [] },
      { type: "repository", name: "team/active", actions: ["pull", "push"] },
    ])
  })

  it("probes repositoryExists for unconfigured legacy push scopes outside the DB transaction", async () => {
    mocks.metadata.mockImplementation(async (name, tx) => {
      mocks.events.push(`${tx ? "read" : "preread"}:${name}`)
      return {
        visibility: "public",
        configured: false,
        deleted: false,
        deleting: false,
        deletingAt: null,
      }
    })
    mocks.repositoryExists.mockImplementation(async (name: string) => {
      expect(mocks.active).toBe(false)
      mocks.events.push(`http-exists:${name}`)
      return name === "legacy-existing"
    })
    const request = new Request(
      "http://localhost/api/registry/token?service=dockyard-registry&scope=repository:legacy-existing:pull,push,delete&scope=repository:legacy-new:pull,push,delete",
      {
        headers: {
          Authorization: `Basic ${Buffer.from("maintainer:dummy").toString("base64")}`,
        },
      },
    )
    const response = await GET(request)
    expect(response.status).toBe(200)
    expect(mocks.events).toEqual([
      "preread:legacy-existing",
      "http-exists:legacy-existing",
      "preread:legacy-new",
      "http-exists:legacy-new",
      "begin",
      "lock:legacy-existing",
      "lock:legacy-new",
      "read:legacy-existing",
      "read:legacy-new",
      "sign",
      "commit",
    ])
    expect(mocks.sign.mock.calls[0][1]).toEqual([
      {
        type: "repository",
        name: "legacy-existing",
        actions: ["pull", "push", "delete"],
      },
      { type: "repository", name: "legacy-new", actions: ["pull"] },
    ])
  })

  it("skips Distribution HTTP when DB metadata already resolves a legacy push scope", async () => {
    mocks.metadata.mockImplementation(async (name, tx) => {
      mocks.events.push(`${tx ? "read" : "preread"}:${name}`)
      return {
        visibility: "public",
        configured: true,
        deleted: false,
        deleting: false,
        deletingAt: null,
      }
    })
    const request = new Request(
      "http://localhost/api/registry/token?service=dockyard-registry&scope=repository:legacy-configured:pull,push",
      {
        headers: {
          Authorization: `Basic ${Buffer.from("maintainer:dummy").toString("base64")}`,
        },
      },
    )
    const response = await GET(request)
    expect(response.status).toBe(200)
    expect(mocks.repositoryExists).not.toHaveBeenCalled()
    expect(mocks.sign.mock.calls[0][1]).toEqual([
      {
        type: "repository",
        name: "legacy-configured",
        actions: ["pull", "push"],
      },
    ])
  })
})
