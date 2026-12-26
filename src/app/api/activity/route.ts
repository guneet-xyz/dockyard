import { desc } from "drizzle-orm"
import { NextResponse } from "next/server"

import { requireUser } from "@/lib/auth"
import { db } from "@/lib/db"
import { auditEvents } from "@/lib/db/schema"
import { apiError } from "@/lib/http"
import type { KeyExtension } from "@/lib/types"

export const dynamic = "force-dynamic"

// Other events keep their details private to the database.
function keyExtension(
  action: string,
  details: Record<string, unknown>,
): KeyExtension | null {
  if (action !== "key.extend") return null
  const { previousExpiresAt, expiresAt, rotated } = details as KeyExtension
  return { previousExpiresAt, expiresAt, rotated }
}

export async function GET() {
  try {
    await requireUser(true)
    const events = await db()
      .select({
        id: auditEvents.id,
        actor: auditEvents.actor,
        action: auditEvents.action,
        target: auditEvents.target,
        createdAt: auditEvents.createdAt,
        details: auditEvents.details,
      })
      .from(auditEvents)
      .orderBy(desc(auditEvents.createdAt))
      .limit(100)
    return NextResponse.json(
      {
        events: events.map(({ details, ...event }) => ({
          ...event,
          extension: keyExtension(event.action, details),
        })),
      },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    return apiError(error)
  }
}
