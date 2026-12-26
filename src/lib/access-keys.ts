import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto"
import { and, eq, isNull } from "drizzle-orm"

import { consumeCredentialAttempt, resetCredentialAttempts } from "./auth"
import { db, type DatabaseExecutor } from "./db"
import { accessKeys, users } from "./db/schema"
import { HttpError } from "./http"
import type { KeyGrant, SessionUser } from "./types"

export function keyUsername(id: string) {
  return `_key_${id}`
}
export function keyId(username: string) {
  const match =
    /^_key_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      username,
    )
  return match?.[1].toLowerCase() ?? null
}
export function hashKeySecret(secret: string) {
  return createHash("sha256").update(secret).digest("hex")
}
export function generateKeyCredentials(id: string = randomUUID()) {
  const secret = `dk_${randomBytes(32).toString("base64url")}`
  return {
    id,
    username: keyUsername(id),
    secret,
    secretHash: hashKeySecret(secret),
  }
}

function keyExpired(expiresAt: Date | null, now: number) {
  return Boolean(
    expiresAt &&
    Math.floor(expiresAt.getTime() / 1000) <= Math.floor(now / 1000),
  )
}

// Locks the key and its owner so changes serialize with revocation, rotation,
// extension, and owner disablement. Other users' keys look missing.
export async function lockManagedKey(
  tx: Pick<DatabaseExecutor, "select">,
  id: string,
  actor: SessionUser,
) {
  const [row] = await tx
    .select({ key: accessKeys, ownerEnabled: users.enabled })
    .from(accessKeys)
    .innerJoin(users, eq(users.id, accessKeys.ownerId))
    .where(
      and(
        eq(accessKeys.id, id),
        actor.role === "admin" ? undefined : eq(accessKeys.ownerId, actor.id),
      ),
    )
    .limit(1)
    .for("update")
  if (!row) throw new HttpError(404, "Key not found.")
  return { ...row.key, ownerEnabled: row.ownerEnabled }
}

export function assertExpiryAllowed(expiresAt: Date | null, now = Date.now()) {
  if (
    expiresAt &&
    (expiresAt.getTime() <= now + 1000 ||
      expiresAt.getTime() > now + 366 * 24 * 60 * 60 * 1000)
  )
    throw new HttpError(
      400,
      "Expiry must be in the future and within one year.",
    )
}

export function assertKeyRotatable(
  key: {
    revokedAt: Date | null
    expiresAt: Date | null
    ownerEnabled: boolean
  },
  now = Date.now(),
) {
  if (key.revokedAt)
    throw new HttpError(
      409,
      "Revoked keys cannot be rotated. Create a new key.",
    )
  if (keyExpired(key.expiresAt, now))
    throw new HttpError(
      409,
      "Expired keys cannot be rotated. Extend the key with a new secret, or create a new key.",
    )
  if (!key.ownerEnabled)
    throw new HttpError(
      409,
      "Keys belonging to a disabled owner cannot be rotated.",
    )
}

export function assertKeyExtendable(
  key: {
    revokedAt: Date | null
    expiresAt: Date | null
    ownerEnabled: boolean
  },
  change: { expiresAt: Date | null; rotate: boolean },
  now = Date.now(),
) {
  if (key.revokedAt)
    throw new HttpError(
      409,
      "Revoked keys cannot be extended. Create a new key.",
    )
  if (!key.ownerEnabled)
    throw new HttpError(
      409,
      "Keys belonging to a disabled owner cannot be extended.",
    )
  if (!key.expiresAt)
    throw new HttpError(
      409,
      "This key does not expire, so there is nothing to extend.",
    )
  // Otherwise a secret that already stopped working would become valid again.
  if (!change.rotate && keyExpired(key.expiresAt, now))
    throw new HttpError(
      409,
      "This key has expired. Extend it with a new secret instead.",
    )
  assertExpiryAllowed(change.expiresAt, now)
  if (change.expiresAt && change.expiresAt.getTime() <= key.expiresAt.getTime())
    throw new HttpError(
      409,
      "The new expiry must be later than the current one.",
    )
}

export type AuthenticatedKey = {
  id: string
  subject: string
  grants: KeyGrant[]
  expiresAt: Date | null
  user: SessionUser
}

export async function authenticateAccessKey(
  username: string,
  secret: string,
  ip = "unknown",
): Promise<AuthenticatedKey | null> {
  const id = keyId(username)
  if (!id || !secret || secret.length > 128) return null
  await consumeCredentialAttempt(keyUsername(id), ip)
  const [row] = await db()
    .select({
      key: accessKeys,
      user: {
        id: users.id,
        username: users.username,
        name: users.name,
        role: users.role,
        enabled: users.enabled,
      },
    })
    .from(accessKeys)
    .innerJoin(users, eq(users.id, accessKeys.ownerId))
    .where(eq(accessKeys.id, id))
    .limit(1)
  const actual = Buffer.from(hashKeySecret(secret), "hex")
  const expected = Buffer.from(row?.key.secretHash ?? "0".repeat(64), "hex")
  const valid =
    expected.length === actual.length && timingSafeEqual(actual, expected)
  if (
    !row ||
    !valid ||
    !row.user.enabled ||
    row.key.revokedAt ||
    (row.key.expiresAt &&
      Math.floor(row.key.expiresAt.getTime() / 1000) <=
        Math.floor(Date.now() / 1000))
  )
    return null
  await resetCredentialAttempts(keyUsername(id), ip)
  // A concurrent rotation must invalidate authentication that read the previous hash.
  const updated = await db()
    .update(accessKeys)
    .set({ lastUsedAt: new Date() })
    .where(
      and(
        eq(accessKeys.id, id),
        isNull(accessKeys.revokedAt),
        eq(accessKeys.secretHash, row.key.secretHash),
      ),
    )
    .returning({ id: accessKeys.id })
  if (!updated.length) return null
  return {
    id,
    subject: keyUsername(id),
    grants: row.key.grants,
    expiresAt: row.key.expiresAt,
    user: row.user,
  }
}
