import { PgDialect } from "drizzle-orm/pg-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { POST as loginRoute } from "@/app/api/auth/login/route"
import { POST as rotateKeyRoute } from "@/app/api/keys/[id]/rotate/route"
import {
  checkCredentials,
  clearSubjectCredentialAttempts,
  consumeCredentialAttempt,
  credentialAttemptKey,
  credentialAttemptSubject,
  IP_ATTEMPT_LIMIT,
  ipAttemptKey,
  LOGIN_ATTEMPT_CLEANUP_INTERVAL_MS,
  pruneExpiredLoginAttemptsIfDue,
  resetLoginAttemptCleanupTimer,
  USER_IP_ATTEMPT_LIMIT,
} from "@/lib/auth"
import { loginAttempts, users } from "@/lib/db/schema"

type AttemptRow = {
  key: string
  subject: string | null
  count: number
  resetAt: Date
}

type UserRow = {
  id: string
  username: string
  name: string
  passwordHash: string
  role: "admin" | "maintainer" | "viewer"
  enabled: boolean
}

const mocks = vi.hoisted(() => ({
  attempts: new Map<string, AttemptRow>(),
  users: new Map<string, UserRow>(),
  compare: vi.fn(),
  deleteQueries: [] as Array<{ sql: string; params: unknown[] }>,
  failNextDelete: false,
  rotateKeyRow: null as null | {
    key: {
      id: string
      ownerId: string
      name: string
      grants: unknown[]
      expiresAt: Date | null
      revokedAt: Date | null
    }
    ownerEnabled: boolean
  },
  sessionUser: null as null | {
    id: string
    username: string
    name: string
    role: "admin" | "maintainer" | "viewer"
    enabled: boolean
  },
}))

const dialect = new PgDialect()

function executeDelete(condition: unknown) {
  const query = dialect.sqlToQuery(condition as never)
  mocks.deleteQueries.push(query)
  if (mocks.failNextDelete) {
    mocks.failNextDelete = false
    return Promise.reject(new Error("transient db error"))
  }
  if (query.sql.includes('"key" =')) {
    const key = query.params[0] as string
    mocks.attempts.delete(key)
  } else if (query.sql.includes('"subject" =')) {
    const subject = query.params[0] as string
    for (const [key, row] of mocks.attempts.entries()) {
      if (row.subject === subject) mocks.attempts.delete(key)
    }
  } else if (query.sql.includes('"reset_at" <')) {
    const cutoff = new Date(query.params[0] as string | Date)
    for (const [key, row] of mocks.attempts.entries()) {
      if (row.resetAt.getTime() < cutoff.getTime()) mocks.attempts.delete(key)
    }
  }
  return Promise.resolve()
}

function createFakeDb() {
  const client = {
    select: () => ({
      from: (table: unknown) => ({
        innerJoin: () => ({
          where: () => ({
            limit: () => ({
              for: async () => (mocks.rotateKeyRow ? [mocks.rotateKeyRow] : []),
              then: (resolve: (value: unknown) => void) =>
                resolve(mocks.sessionUser ? [mocks.sessionUser] : []),
            }),
          }),
        }),
        where: (condition: unknown) => ({
          limit: async () => {
            if (table === users) {
              const query = dialect.sqlToQuery(condition as never)
              const username = query.params[0] as string
              const found = mocks.users.get(username)
              return found ? [found] : []
            }
            return []
          },
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: AttemptRow | Record<string, unknown>) => {
        if (table !== loginAttempts) return Promise.resolve()
        const input = values as AttemptRow
        return {
          onConflictDoUpdate: () => ({
            returning: async () => {
              const now = new Date()
              const existing = mocks.attempts.get(input.key)
              let next: AttemptRow
              if (existing && existing.resetAt.getTime() >= now.getTime()) {
                next = {
                  key: input.key,
                  subject: input.subject,
                  count: existing.count + 1,
                  resetAt: existing.resetAt,
                }
              } else {
                next = {
                  key: input.key,
                  subject: input.subject,
                  count: 1,
                  resetAt: input.resetAt,
                }
              }
              mocks.attempts.set(input.key, next)
              return [next]
            },
          }),
        }
      },
    }),
    update: (table: unknown) => ({
      set: () => ({
        where: async (condition: unknown) => {
          if (table !== loginAttempts) return
          const query = dialect.sqlToQuery(condition as never)
          const key = query.params[0] as string
          const now = new Date(query.params[1] as string | Date)
          const existing = mocks.attempts.get(key)
          if (existing && existing.resetAt.getTime() > now.getTime()) {
            existing.count = Math.max(existing.count - 1, 0)
          }
        },
      }),
    }),
    delete: () => ({
      where: (condition: unknown) => executeDelete(condition),
    }),
  }
  return {
    ...client,
    transaction: async <T>(callback: (tx: typeof client) => Promise<T>) =>
      callback(client),
  }
}

vi.mock("@/lib/db", () => ({
  db: () => createFakeDb(),
}))

vi.mock("bcryptjs", () => ({
  default: {
    compare: (...args: unknown[]) => mocks.compare(...args),
  },
}))

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (mocks.sessionUser ? { value: "session-token" } : undefined),
  }),
}))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"))
  vi.clearAllMocks()
  mocks.attempts.clear()
  mocks.users.clear()
  mocks.deleteQueries.length = 0
  mocks.failNextDelete = false
  mocks.rotateKeyRow = null
  mocks.sessionUser = null
  resetLoginAttemptCleanupTimer()

  mocks.users.set("admin", {
    id: "u-admin",
    username: "admin",
    name: "Admin",
    passwordHash: "hash:correct-admin",
    role: "admin",
    enabled: true,
  })
  mocks.users.set("viewer", {
    id: "u-viewer",
    username: "viewer",
    name: "Viewer",
    passwordHash: "hash:correct-viewer",
    role: "viewer",
    enabled: true,
  })
  mocks.compare.mockImplementation(
    async (password: string, passwordHash: string) =>
      passwordHash === `hash:${password}`,
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("dual-bucket login throttling and cleanup", () => {
  it("isolates per-account lockouts across client IPs so one IP cannot lock out another", async () => {
    const attackerIp = "198.51.100.10"
    const legitimateIp = "203.0.113.25"

    for (let attempt = 0; attempt < USER_IP_ATTEMPT_LIMIT; attempt++) {
      expect(await checkCredentials("admin", "wrong", attackerIp)).toBeNull()
    }

    const compareCallsBeforeBlock = mocks.compare.mock.calls.length
    await expect(
      checkCredentials("admin", "correct-admin", attackerIp),
    ).rejects.toMatchObject({ status: 429 })
    // Blocked before bcrypt runs.
    expect(mocks.compare.mock.calls.length).toBe(compareCallsBeforeBlock)

    // Legitimate user on another IP is completely unaffected and can sign in.
    const signedIn = await checkCredentials(
      "admin",
      "correct-admin",
      legitimateIp,
    )
    expect(signedIn?.username).toBe("admin")
  })

  it("blocks password spraying per IP before bcrypt and without creating unbounded uip rows", async () => {
    const sprayIp = "198.51.100.44"

    for (let index = 0; index < IP_ATTEMPT_LIMIT; index++) {
      expect(
        await checkCredentials(`spray-user-${index}`, "wrong", sprayIp),
      ).toBeNull()
    }

    expect(mocks.compare).toHaveBeenCalledTimes(IP_ATTEMPT_LIMIT)
    const rowsAtLimit = mocks.attempts.size
    // 1 ip: bucket + IP_ATTEMPT_LIMIT uip: buckets
    expect(rowsAtLimit).toBe(1 + IP_ATTEMPT_LIMIT)

    // Additional sprayed usernames are rejected at the per-IP check before
    // creating any new uip: rows or invoking bcrypt.compare.
    for (let extra = 0; extra < 10; extra++) {
      const target = `overflow-user-${extra}`
      await expect(
        checkCredentials(target, "wrong", sprayIp),
      ).rejects.toMatchObject({ status: 429 })
      expect(mocks.attempts.has(credentialAttemptKey(target, sprayIp))).toBe(
        false,
      )
    }

    expect(mocks.compare).toHaveBeenCalledTimes(IP_ATTEMPT_LIMIT)
    expect(mocks.attempts.size).toBe(rowsAtLimit)

    // Another IP is unaffected by the sprayer's IP throttle.
    const otherUser = await checkCredentials(
      "admin",
      "correct-admin",
      "203.0.113.99",
    )
    expect(otherUser?.username).toBe("admin")
  })

  it("prevents a mixed valid+spray attacker from wiping their per-IP spray count", async () => {
    const ip = "198.51.100.77"

    // Accumulate 15 failed spray attempts.
    for (let index = 0; index < 15; index++) {
      expect(await checkCredentials(`missing-${index}`, "wrong", ip)).toBeNull()
    }
    expect(mocks.attempts.get(ipAttemptKey(ip))?.count).toBe(15)

    // Valid login resets only (viewer, ip) and refunds only its own single IP attempt;
    // the 15 failed spray attempts remain intact.
    const viewer = await checkCredentials("viewer", "correct-viewer", ip)
    expect(viewer?.username).toBe("viewer")
    expect(mocks.attempts.has(credentialAttemptKey("viewer", ip))).toBe(false)
    expect(mocks.attempts.get(ipAttemptKey(ip))?.count).toBe(15)

    // Remaining spray budget is exactly IP_ATTEMPT_LIMIT - 15.
    for (let index = 0; index < IP_ATTEMPT_LIMIT - 15; index++) {
      expect(await checkCredentials(`more-${index}`, "wrong", ip)).toBeNull()
    }
    await expect(
      checkCredentials("viewer", "correct-viewer", ip),
    ).rejects.toMatchObject({ status: 429 })
  })

  it("allows sustained valid authentications from one IP without tripping the spray limit", async () => {
    const ciIp = "203.0.113.50"
    for (let index = 0; index < IP_ATTEMPT_LIMIT + 25; index++) {
      const authenticated = await checkCredentials(
        "viewer",
        "correct-viewer",
        ciIp,
      )
      expect(authenticated?.username).toBe("viewer")
    }
    expect(mocks.attempts.get(ipAttemptKey(ciIp))?.count).toBe(0)
  })

  it("clears all per-(subject, IP) buckets across IPs on subject reset and key rotation", async () => {
    const keyId = "11111111-2222-4333-8444-555555555555"
    const subjectUser = `_key_${keyId}`
    const otherUser = "admin"

    await consumeCredentialAttempt(subjectUser, "198.51.100.1")
    await consumeCredentialAttempt(subjectUser, "198.51.100.2")
    await consumeCredentialAttempt(otherUser, "198.51.100.1")

    expect(
      mocks.attempts.get(credentialAttemptKey(subjectUser, "198.51.100.1"))
        ?.subject,
    ).toBe(credentialAttemptSubject(subjectUser))

    await clearSubjectCredentialAttempts(subjectUser)

    expect(
      mocks.attempts.has(credentialAttemptKey(subjectUser, "198.51.100.1")),
    ).toBe(false)
    expect(
      mocks.attempts.has(credentialAttemptKey(subjectUser, "198.51.100.2")),
    ).toBe(false)
    // Per-IP buckets and other subjects are untouched.
    expect(mocks.attempts.has(ipAttemptKey("198.51.100.1"))).toBe(true)
    expect(mocks.attempts.has(ipAttemptKey("198.51.100.2"))).toBe(true)
    expect(
      mocks.attempts.has(credentialAttemptKey(otherUser, "198.51.100.1")),
    ).toBe(true)

    // Verify POST /api/keys/[id]/rotate also clears all (key, IP) rows by subject.
    await consumeCredentialAttempt(subjectUser, "203.0.113.10")
    await consumeCredentialAttempt(subjectUser, "203.0.113.11")
    vi.stubEnv("APP_URL", "https://dockyard.example.com")
    mocks.sessionUser = {
      id: "u-admin",
      username: "admin",
      name: "Admin",
      role: "admin",
      enabled: true,
    }
    mocks.rotateKeyRow = {
      key: {
        id: keyId,
        ownerId: "u-admin",
        name: "ci-key",
        grants: [],
        expiresAt: null,
        revokedAt: null,
      },
      ownerEnabled: true,
    }
    const response = await rotateKeyRoute(
      new Request(`https://dockyard.example.com/api/keys/${keyId}/rotate`, {
        method: "POST",
        headers: { origin: "https://dockyard.example.com" },
      }),
      { params: Promise.resolve({ id: keyId }) },
    )
    expect(response.status).toBe(200)
    expect(
      mocks.attempts.has(credentialAttemptKey(subjectUser, "203.0.113.10")),
    ).toBe(false)
    expect(
      mocks.attempts.has(credentialAttemptKey(subjectUser, "203.0.113.11")),
    ).toBe(false)
  })

  it("opportunistically prunes expired login_attempts rows on a throttled interval", async () => {
    const expiredKey = "uip:expired:row"
    const activeKey = "uip:active:row"
    const now = new Date()
    mocks.attempts.set(expiredKey, {
      key: expiredKey,
      subject: "s1",
      count: 5,
      resetAt: new Date(now.getTime() - 1000),
    })
    mocks.attempts.set(activeKey, {
      key: activeKey,
      subject: "s2",
      count: 3,
      resetAt: new Date(now.getTime() + 10 * 60 * 1000),
    })

    // First attempt triggers cleanup.
    await consumeCredentialAttempt("alice", "203.0.113.1")
    expect(mocks.attempts.has(expiredKey)).toBe(false)
    expect(mocks.attempts.has(activeKey)).toBe(true)

    // Add another expired row within the cleanup interval; should NOT prune yet.
    const recentExpiredKey = "uip:expired:recent"
    mocks.attempts.set(recentExpiredKey, {
      key: recentExpiredKey,
      subject: "s3",
      count: 2,
      resetAt: new Date(now.getTime() - 500),
    })
    vi.advanceTimersByTime(LOGIN_ATTEMPT_CLEANUP_INTERVAL_MS - 1000)
    expect(await pruneExpiredLoginAttemptsIfDue(new Date())).toBe(false)
    expect(mocks.attempts.has(recentExpiredKey)).toBe(true)

    // Once the cleanup interval elapses, pruning runs again.
    vi.advanceTimersByTime(1000)
    expect(await pruneExpiredLoginAttemptsIfDue(new Date())).toBe(true)
    expect(mocks.attempts.has(recentExpiredKey)).toBe(false)
    expect(mocks.attempts.has(activeKey)).toBe(true)

    // A transient cleanup failure is logged without breaking authentication
    // and resets the timer so the next attempt retries.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.advanceTimersByTime(LOGIN_ATTEMPT_CLEANUP_INTERVAL_MS)
    mocks.failNextDelete = true
    expect(await pruneExpiredLoginAttemptsIfDue(new Date())).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      "Failed to prune expired login attempts:",
      expect.any(Error),
    )
    expect(await pruneExpiredLoginAttemptsIfDue(new Date())).toBe(true)

    // Verify checkCredentials() and consumeCredentialAttempt() still succeed
    // when opportunistic pruning fails with a transient DB error.
    vi.advanceTimersByTime(LOGIN_ATTEMPT_CLEANUP_INTERVAL_MS)
    mocks.failNextDelete = true
    const signedIn = await checkCredentials(
      "admin",
      "correct-admin",
      "203.0.113.88",
    )
    expect(signedIn?.username).toBe("admin")
    expect(warnSpy).toHaveBeenCalledTimes(2)
    // Next attempt retries and succeeds at pruning.
    expect(await pruneExpiredLoginAttemptsIfDue(new Date())).toBe(true)
    warnSpy.mockRestore()
  })

  it("extracts spoof-resistant client IP in POST /api/auth/login with TRUSTED_PROXIES", async () => {
    vi.stubEnv("APP_URL", "https://dockyard.example.com")
    vi.stubEnv("TRUSTED_PROXIES", "10.88.0.0/16")

    const response = await loginRoute(
      new Request("https://dockyard.example.com/api/auth/login", {
        method: "POST",
        headers: {
          origin: "https://dockyard.example.com",
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.99, 203.0.113.8, 10.88.0.2",
        },
        body: JSON.stringify({ username: "admin", password: "wrong" }),
      }),
    )
    expect(response.status).toBe(401)
    expect(mocks.attempts.has(ipAttemptKey("203.0.113.8"))).toBe(true)
    expect(
      mocks.attempts.has(credentialAttemptKey("admin", "203.0.113.8")),
    ).toBe(true)
    expect(mocks.attempts.has(ipAttemptKey("198.51.100.99"))).toBe(false)
    expect(mocks.attempts.has(ipAttemptKey("10.88.0.2"))).toBe(false)
  })
})
