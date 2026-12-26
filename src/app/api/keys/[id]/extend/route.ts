import { eq } from "drizzle-orm"
import { NextResponse } from "next/server"
import { z } from "zod"

import {
  assertKeyExtendable,
  generateKeyCredentials,
  keyUsername,
  lockManagedKey,
} from "@/lib/access-keys"
import { clearSubjectCredentialAttempts, requireUser } from "@/lib/auth"
import { config } from "@/lib/config"
import { db } from "@/lib/db"
import { accessKeys, auditEvents } from "@/lib/db/schema"
import { apiError, assertSameOrigin, jsonBody } from "@/lib/http"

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
    const input = z
      .object({
        expiresAt: z.iso.datetime({ offset: true }).nullable(),
        rotate: z.boolean(),
      })
      .parse(await jsonBody(request))
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null
    const result = await db().transaction(async (tx) => {
      const key = await lockManagedKey(tx, id, actor)
      const now = new Date()
      assertKeyExtendable(
        key,
        { expiresAt, rotate: input.rotate },
        now.getTime(),
      )
      const rotated = input.rotate ? generateKeyCredentials(key.id) : null
      await tx
        .update(accessKeys)
        .set({
          expiresAt,
          ...(rotated && {
            secretHash: rotated.secretHash,
            rotatedAt: now,
            lastUsedAt: null,
          }),
        })
        .where(eq(accessKeys.id, id))
      if (rotated) await clearSubjectCredentialAttempts(rotated.username, tx)
      await tx.insert(auditEvents).values({
        actor: actor.username,
        action: "key.extend",
        target: key.name,
        details: {
          keyId: id,
          ownerId: key.ownerId,
          previousExpiresAt: key.expiresAt?.toISOString() ?? null,
          expiresAt: expiresAt?.toISOString() ?? null,
          rotated: input.rotate,
        },
      })
      return {
        id,
        username: keyUsername(id),
        ...(rotated && { secret: rotated.secret }),
        name: key.name,
        grants: key.grants,
        expiresAt,
        registryHost: config.registryHost,
      }
    })
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
    return apiError(error)
  }
}
