import { eq } from "drizzle-orm"
import { NextResponse } from "next/server"
import { z } from "zod"

import {
  assertKeyRotatable,
  generateKeyCredentials,
  lockManagedKey,
} from "@/lib/access-keys"
import { clearSubjectCredentialAttempts, requireUser } from "@/lib/auth"
import { config } from "@/lib/config"
import { db } from "@/lib/db"
import { accessKeys, auditEvents } from "@/lib/db/schema"
import { apiError, assertSameOrigin } from "@/lib/http"

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    assertSameOrigin(request)
    const actor = await requireUser()
    const id = z
      .uuid()
      .parse((await context.params).id)
      .toLowerCase()
    const credentials = await db().transaction(async (tx) => {
      // Serialize rotation with revocation and owner disablement; never revive an inactive key.
      const key = await lockManagedKey(tx, id, actor)
      assertKeyRotatable(key)
      const rotated = generateKeyCredentials(key.id)
      const rotatedAt = new Date()
      await tx
        .update(accessKeys)
        .set({ secretHash: rotated.secretHash, rotatedAt, lastUsedAt: null })
        .where(eq(accessKeys.id, id))
      await clearSubjectCredentialAttempts(rotated.username, tx)
      await tx.insert(auditEvents).values({
        actor: actor.username,
        action: "key.rotate",
        target: key.name,
        details: {
          keyId: id,
          ownerId: key.ownerId,
          rotatedAt: rotatedAt.toISOString(),
        },
      })
      return {
        id,
        username: rotated.username,
        secret: rotated.secret,
        name: key.name,
        grants: key.grants,
        expiresAt: key.expiresAt,
        registryHost: config.registryHost,
      }
    })
    return NextResponse.json(credentials, {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
    return apiError(error)
  }
}
