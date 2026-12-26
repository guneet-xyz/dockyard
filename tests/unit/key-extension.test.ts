import { PgDialect } from "drizzle-orm/pg-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GET as activityRoute } from "@/app/api/activity/route"
import { POST } from "@/app/api/keys/[id]/extend/route"
import { hashKeySecret, keyUsername } from "@/lib/access-keys"
import { accessKeys, auditEvents, loginAttempts } from "@/lib/db/schema"
import { HttpError } from "@/lib/http"

const id = "5f6f1c0e-8a4b-4a53-9f0e-2f7a1b7c9d10"
const now = new Date("2026-12-26T12:00:00.000Z")
const days = (n: number) => new Date(now.getTime() + n * 86_400_000)
const oldHash = hashKeySecret("dk_old")

type Key = {
  id: string
  ownerId: string
  name: string
  secretHash: string
  grants: unknown[]
  expiresAt: Date | null
  revokedAt: Date | null
  lastUsedAt: Date | null
  rotatedAt: Date | null
}
type State = {
  key: Key
  ownerEnabled: boolean
  attempts: number
  audits: Array<Record<string, unknown>>
}

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  state: null as unknown,
  lock: Promise.resolve() as Promise<void>,
  failAudit: false,
}))
const state = () => mocks.state as State

// Holds the row lock from SELECT ... FOR UPDATE until the transaction ends, and
// applies writes only on commit, like PostgreSQL.
async function transaction<T>(callback: (tx: unknown) => Promise<T>) {
  let draft: State | null = null
  let release = () => {}
  const lockRow = async (condition: Parameters<PgDialect["sqlToQuery"]>[0]) => {
    const previous = mocks.lock
    mocks.lock = new Promise((resolve) => (release = resolve))
    await previous
    draft = structuredClone(state())
    const { sql, params } = new PgDialect().sqlToQuery(condition)
    const visible =
      params[0] === draft.key.id &&
      (!sql.includes('"owner_id" =') || params[1] === draft.key.ownerId)
    return visible ? [{ key: draft.key, ownerEnabled: draft.ownerEnabled }] : []
  }
  const tx = {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (condition: Parameters<typeof lockRow>[0]) => ({
            limit: () => ({ for: () => lockRow(condition) }),
          }),
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Partial<Key>) => ({
        where: async () => {
          expect(table).toBe(accessKeys)
          Object.assign(draft!.key, values)
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async () => {
        expect(table).toBe(loginAttempts)
        draft!.attempts = 0
      },
    }),
    insert: (table: unknown) => ({
      values: async (event: Record<string, unknown>) => {
        expect(table).toBe(auditEvents)
        if (mocks.failAudit) throw new Error("audit write failed")
        draft!.audits.push(event)
      },
    }),
  }
  try {
    const result = await callback(tx)
    mocks.state = draft
    return result
  } finally {
    release()
  }
}

vi.mock("@/lib/db", () => ({
  db: () => ({
    transaction,
    select: () => ({
      from: () => ({
        orderBy: () => ({ limit: async () => state().audits }),
      }),
    }),
  }),
}))
vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  requireUser: mocks.requireUser,
}))

const owner = {
  id: "owner-id",
  username: "owner",
  name: "Owner",
  role: "viewer" as const,
  enabled: true,
}

function extend(
  body: unknown,
  { origin = "http://localhost:3000", keyId = id } = {},
) {
  return POST(
    new Request(`http://localhost:3000/api/keys/${keyId}/extend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: keyId }) },
  )
}
const plain = (expiresAt: Date | null) =>
  extend({ expiresAt: expiresAt?.toISOString() ?? null, rotate: false })
const rotating = (expiresAt: Date | null) =>
  extend({ expiresAt: expiresAt?.toISOString() ?? null, rotate: true })

async function expectRejected(
  response: Response,
  status: number,
  message: string,
  before: State,
) {
  expect(response.status).toBe(status)
  expect((await response.json()).error).toContain(message)
  expect(state()).toEqual(before)
}

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] })
  mocks.requireUser.mockReset().mockResolvedValue(owner)
  mocks.lock = Promise.resolve()
  mocks.failAudit = false
  mocks.state = {
    key: {
      id,
      ownerId: owner.id,
      name: "release",
      secretHash: oldHash,
      grants: [{ type: "project", target: "team", actions: ["pull"] }],
      expiresAt: days(6),
      revokedAt: null,
      lastUsedAt: days(-1),
      rotatedAt: days(-30),
    },
    ownerEnabled: true,
    attempts: 20,
    audits: [],
  } satisfies State
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("extending a key without rotating it", () => {
  it("changes only the expiry and keeps lockouts", async () => {
    const before = structuredClone(state())
    const response = await plain(days(90))
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    const body = await response.json()
    expect(body).toMatchObject({
      id,
      username: keyUsername(id),
      name: "release",
      expiresAt: days(90).toISOString(),
    })
    expect(body).not.toHaveProperty("secret")
    expect(body).not.toHaveProperty("secretHash")
    expect(state().key).toEqual({ ...before.key, expiresAt: days(90) })
    expect(state().attempts).toBe(20)
    expect(state().audits).toEqual([
      {
        actor: "owner",
        action: "key.extend",
        target: "release",
        details: {
          keyId: id,
          ownerId: owner.id,
          previousExpiresAt: days(6).toISOString(),
          expiresAt: days(90).toISOString(),
          rotated: false,
        },
      },
    ])
  })

  it("can remove the expiry", async () => {
    expect((await plain(null)).status).toBe(200)
    expect(state().key.expiresAt).toBeNull()
    expect(state().key.secretHash).toBe(oldHash)
  })
})

describe("extending and rotating a key", () => {
  it("applies both changes, clears lockouts, and returns the secret once", async () => {
    const before = structuredClone(state())
    const response = await rotating(days(365))
    expect(response.status).toBe(200)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    const body = await response.json()
    expect(body.secret).toMatch(/^dk_[A-Za-z0-9_-]{43}$/)
    expect(state().key).toEqual({
      ...before.key,
      expiresAt: days(365),
      secretHash: hashKeySecret(body.secret),
      rotatedAt: now,
      lastUsedAt: null,
    })
    expect(state().attempts).toBe(0)
    expect(state().audits).toHaveLength(1)
    expect(state().audits[0].details).toMatchObject({ rotated: true })
    const audit = JSON.stringify(state().audits)
    expect(audit.includes(body.secret)).toBe(false)
    expect(audit).not.toContain(state().key.secretHash)
  })

  it("changes nothing when any part of the transaction fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.failAudit = true
    const before = structuredClone(state())
    const response = await rotating(days(90))
    expect(response.status).toBe(500)
    expect(await response.json()).not.toHaveProperty("secret")
    expect(state()).toEqual(before)
  })
})

describe("who can extend a key", () => {
  it("lets administrators extend other users' keys", async () => {
    mocks.requireUser.mockResolvedValue({
      ...owner,
      id: "admin-id",
      username: "admin",
      role: "admin",
    })
    expect((await plain(days(30))).status).toBe(200)
    expect(state().audits[0]).toMatchObject({ actor: "admin" })
  })

  it("hides other users' keys, even from maintainers", async () => {
    mocks.requireUser.mockResolvedValue({
      ...owner,
      id: "other-id",
      role: "maintainer",
    })
    const before = structuredClone(state())
    await expectRejected(await plain(days(30)), 404, "Key not found", before)
    await expectRejected(await rotating(days(30)), 404, "Key not found", before)
  })

  it("requires a browser session, so a key cannot extend itself", async () => {
    mocks.requireUser.mockRejectedValue(
      new HttpError(401, "Please sign in to continue."),
    )
    const before = structuredClone(state())
    await expectRejected(await plain(days(30)), 401, "sign in", before)
  })

  it("rejects other origins", async () => {
    const before = structuredClone(state())
    await expectRejected(
      await extend(
        { expiresAt: null, rotate: false },
        { origin: "https://evil.example" },
      ),
      403,
      "origin",
      before,
    )
  })
})

describe("which keys can be extended", () => {
  it.each([false, true])(
    "never extends a revoked key (rotate: %s)",
    async (rotate) => {
      state().key.revokedAt = days(-1)
      const before = structuredClone(state())
      await expectRejected(
        await extend({ expiresAt: null, rotate }),
        409,
        "Revoked keys",
        before,
      )
    },
  )

  it("extends an expired key only with a new secret", async () => {
    state().key.expiresAt = days(-2)
    const before = structuredClone(state())
    await expectRejected(await plain(days(30)), 409, "has expired", before)
    await expectRejected(await plain(null), 409, "has expired", before)
    expect((await rotating(days(30))).status).toBe(200)
    expect(state().key.expiresAt).toEqual(days(30))
    expect(state().key.secretHash).not.toBe(oldHash)
  })

  it("treats a key as expired from the same second authentication does", async () => {
    state().key.expiresAt = new Date(now.getTime() + 500)
    const before = structuredClone(state())
    await expectRejected(await plain(days(30)), 409, "has expired", before)
  })

  it.each([false, true])(
    "has nothing to extend without an expiry (rotate: %s)",
    async (rotate) => {
      state().key.expiresAt = null
      const before = structuredClone(state())
      await expectRejected(
        await extend({ expiresAt: days(30).toISOString(), rotate }),
        409,
        "does not expire",
        before,
      )
    },
  )

  it("rejects keys of a disabled owner, as rotation does", async () => {
    state().ownerEnabled = false
    const before = structuredClone(state())
    await expectRejected(await rotating(null), 409, "disabled owner", before)
  })
})

describe("which dates are accepted", () => {
  it.each([
    ["shorter", days(100)],
    ["the same", days(200)],
  ])("rejects %s expiry", async (_label, expiresAt) => {
    state().key.expiresAt = days(200)
    const before = structuredClone(state())
    await expectRejected(await plain(expiresAt), 409, "must be later", before)
    await expectRejected(
      await rotating(expiresAt),
      409,
      "must be later",
      before,
    )
  })

  it.each([
    ["past", days(-1)],
    ["more than a year away", days(367)],
  ])("rejects a date that is %s by the server clock", async (_label, date) => {
    state().key.expiresAt = days(-2)
    const before = structuredClone(state())
    await expectRejected(await rotating(date), 400, "within one year", before)
  })

  it.each([
    {},
    null,
    { rotate: false },
    { expiresAt: null },
    { expiresAt: null, rotate: "yes" },
    { expiresAt: "tomorrow", rotate: false },
    { expiresAt: 90, rotate: false },
  ])("rejects malformed input %j", async (body) => {
    const before = structuredClone(state())
    expect((await extend(body)).status).toBe(400)
    expect(state()).toEqual(before)
  })

  it("rejects an invalid key ID", async () => {
    const response = await extend(
      { expiresAt: null, rotate: false },
      { keyId: "not-a-uuid" },
    )
    expect(response.status).toBe(400)
  })
})

describe("concurrent changes", () => {
  it("cannot revive a key revoked while waiting for the lock", async () => {
    let finishRevocation = () => {}
    mocks.lock = new Promise((resolve) => (finishRevocation = resolve))
    const waiting = rotating(days(365))
    await new Promise((resolve) => setTimeout(resolve))
    state().key.revokedAt = now
    const before = structuredClone(state())
    finishRevocation()
    await expectRejected(await waiting, 409, "Revoked keys", before)
  })

  it.each([
    [365, 90],
    [90, 365],
  ])("keeps the later of two extensions (%i, %i)", async (first, second) => {
    const responses = await Promise.all([
      plain(days(first)),
      plain(days(second)),
    ])
    expect(responses.map((response) => response.status)).toEqual([
      200,
      first > second ? 409 : 200,
    ])
    expect(state().key.expiresAt).toEqual(days(365))
  })

  it("rotates only once when the same request is sent twice", async () => {
    const [first, second] = await Promise.all([
      rotating(days(90)),
      rotating(days(90)),
    ])
    expect([first.status, second.status]).toEqual([200, 409])
    const { secret } = await first.json()
    expect(state().key.secretHash).toBe(hashKeySecret(secret))
    expect(state().audits).toHaveLength(1)
  })
})

describe("extension in the activity log", () => {
  it("shows both dates and rotation, but no other event details", async () => {
    state().audits = [
      {
        id: "1",
        action: "key.extend",
        details: {
          keyId: id,
          ownerId: owner.id,
          previousExpiresAt: days(6).toISOString(),
          expiresAt: null,
          rotated: true,
        },
      },
      { id: "2", action: "key.rotate", details: { keyId: id } },
    ]
    const { events } = await (await activityRoute()).json()
    expect(events).toEqual([
      {
        id: "1",
        action: "key.extend",
        extension: {
          previousExpiresAt: days(6).toISOString(),
          expiresAt: null,
          rotated: true,
        },
      },
      { id: "2", action: "key.rotate", extension: null },
    ])
  })
})
