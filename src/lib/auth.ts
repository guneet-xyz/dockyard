import { createHash, randomBytes } from "node:crypto"
import bcrypt from "bcryptjs"
import { and, eq, gt, lt, sql } from "drizzle-orm"
import { cookies } from "next/headers"

import { config } from "./config"
import { db } from "./db"
import { auditEvents, loginAttempts, sessions, users } from "./db/schema"
import { HttpError } from "./http"
import type { SessionUser } from "./types"

const cookieName = "dockyard_session"
const sessionDuration = 7 * 24 * 60 * 60
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000
export const IP_ATTEMPT_LIMIT = 80
export const USER_IP_ATTEMPT_LIMIT = 20
export const LOGIN_ATTEMPT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000
const hash = (token: string) => createHash("sha256").update(token).digest("hex")
// A valid bcrypt hash keeps missing-user checks comparable to real-user checks.
const dummyHash = "$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxfxaXBaKOjxNJFaFSxIXKZSaKS"
let lastAttemptCleanupAt = 0

export async function currentUser(): Promise<SessionUser | null> {
  const token = (await cookies()).get(cookieName)?.value
  if (!token) return null
  const result = await db()
    .select({
      id: users.id,
      username: users.username,
      name: users.name,
      role: users.role,
      enabled: users.enabled,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.id, hash(token)),
        gt(sessions.expiresAt, new Date()),
        eq(users.enabled, true),
      ),
    )
    .limit(1)
  return result[0] ?? null
}

export async function requireUser(admin = false) {
  const user = await currentUser()
  if (!user) throw new HttpError(401, "Please sign in to continue.")
  if (admin && user.role !== "admin")
    throw new HttpError(403, "Administrator access is required.")
  return user
}

function normalizeAttemptIp(ip: string) {
  return ip.trim().toLowerCase() || "unknown"
}

export function credentialAttemptSubject(username: string) {
  return hash(username.toLowerCase())
}

export function ipAttemptKey(ip: string) {
  return `ip:${hash(normalizeAttemptIp(ip))}`
}

export function credentialAttemptKey(username: string, ip = "unknown") {
  return `uip:${credentialAttemptSubject(username)}:${hash(normalizeAttemptIp(ip))}`
}

export async function pruneExpiredLoginAttempts(now = new Date()) {
  await db().delete(loginAttempts).where(lt(loginAttempts.resetAt, now))
}

export async function pruneExpiredLoginAttemptsIfDue(now = new Date()) {
  if (now.getTime() - lastAttemptCleanupAt < LOGIN_ATTEMPT_CLEANUP_INTERVAL_MS)
    return false
  lastAttemptCleanupAt = now.getTime()
  try {
    await pruneExpiredLoginAttempts(now)
    return true
  } catch (error) {
    // Allow a retry on a subsequent attempt without breaking authentication.
    lastAttemptCleanupAt = 0
    console.warn("Failed to prune expired login attempts:", error)
    return false
  }
}

export function resetLoginAttemptCleanupTimer() {
  lastAttemptCleanupAt = 0
}

async function incrementAttemptBucket(
  key: string,
  subject: string | null,
  now: Date,
) {
  const nextReset = new Date(now.getTime() + ATTEMPT_WINDOW_MS)
  // Atomic upsert avoids parallel requests bypassing the limit.
  const [attempt] = await db()
    .insert(loginAttempts)
    .values({
      key,
      subject,
      count: 1,
      resetAt: nextReset,
    })
    .onConflictDoUpdate({
      target: loginAttempts.key,
      set: {
        subject,
        count: sql`CASE WHEN ${loginAttempts.resetAt} < ${now.toISOString()}::timestamptz THEN 1 ELSE ${loginAttempts.count} + 1 END`,
        resetAt: sql`CASE WHEN ${loginAttempts.resetAt} < ${now.toISOString()}::timestamptz THEN ${nextReset.toISOString()}::timestamptz ELSE ${loginAttempts.resetAt} END`,
      },
    })
    .returning()
  return attempt
}

export async function consumeCredentialAttempt(
  username: string,
  ip = "unknown",
) {
  const now = new Date()
  await pruneExpiredLoginAttemptsIfDue(now)
  // Check and consume the per-IP bucket first so an IP-throttled attacker cannot
  // create unbounded per-(username, IP) rows or burn CPU on bcrypt.
  const ipAttempt = await incrementAttemptBucket(ipAttemptKey(ip), null, now)
  if (ipAttempt.count > IP_ATTEMPT_LIMIT)
    throw new HttpError(429, "Too many attempts. Try again in 15 minutes.")

  const userAttempt = await incrementAttemptBucket(
    credentialAttemptKey(username, ip),
    credentialAttemptSubject(username),
    now,
  )
  if (userAttempt.count > USER_IP_ATTEMPT_LIMIT)
    throw new HttpError(429, "Too many attempts. Try again in 15 minutes.")
}

export async function resetCredentialAttempts(
  username: string,
  ip = "unknown",
) {
  const now = new Date()
  await db()
    .delete(loginAttempts)
    .where(eq(loginAttempts.key, credentialAttemptKey(username, ip)))
  // Refund only the single attempt consumed by this valid authentication;
  // do not wipe the per-IP bucket so mixed valid+spray traffic stays throttled.
  await db()
    .update(loginAttempts)
    .set({
      count: sql`GREATEST(${loginAttempts.count} - 1, 0)`,
    })
    .where(
      and(
        eq(loginAttempts.key, ipAttemptKey(ip)),
        gt(loginAttempts.resetAt, now),
      ),
    )
}

export async function clearSubjectCredentialAttempts(
  username: string,
  executor: Pick<ReturnType<typeof db>, "delete"> = db(),
) {
  await executor
    .delete(loginAttempts)
    .where(eq(loginAttempts.subject, credentialAttemptSubject(username)))
}

export async function checkCredentials(
  username: string,
  password: string,
  ip = "unknown",
): Promise<SessionUser | null> {
  if (
    Buffer.byteLength(password, "utf8") > 72 ||
    !username ||
    username.length > 64
  )
    return null
  await consumeCredentialAttempt(username, ip)
  const [user] = await db()
    .select()
    .from(users)
    .where(eq(users.username, username.toLowerCase()))
    .limit(1)
  const valid = await bcrypt.compare(password, user?.passwordHash ?? dummyHash)
  if (!user || !valid || !user.enabled) return null
  await resetCredentialAttempts(username, ip)
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    enabled: user.enabled,
  }
}

export async function createSession(userId: string) {
  const jar = await cookies()
  const previous = jar.get(cookieName)?.value
  if (previous)
    await db()
      .delete(sessions)
      .where(eq(sessions.id, hash(previous)))
  await db().delete(sessions).where(lt(sessions.expiresAt, new Date()))
  const token = randomBytes(32).toString("base64url")
  await db()
    .insert(sessions)
    .values({
      id: hash(token),
      userId,
      expiresAt: new Date(Date.now() + sessionDuration * 1000),
    })
  jar.set(cookieName, token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "lax",
    path: "/",
    maxAge: sessionDuration,
  })
}

export async function endSession() {
  const jar = await cookies()
  const token = jar.get(cookieName)?.value
  if (token)
    await db()
      .delete(sessions)
      .where(eq(sessions.id, hash(token)))
  jar.delete(cookieName)
}

export async function audit(
  actor: string,
  action: string,
  target: string,
  details: Record<string, unknown> = {},
) {
  await db().insert(auditEvents).values({ actor, action, target, details })
}
