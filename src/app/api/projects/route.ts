import { and, eq, isNotNull, isNull } from "drizzle-orm"
import { NextResponse } from "next/server"
import { z } from "zod"

import { audit, currentUser, requireUser } from "@/lib/auth"
import { config } from "@/lib/config"
import { projects } from "@/lib/db/schema"
import { MAX_DESCRIPTION_LENGTH } from "@/lib/description"
import { apiError, assertSameOrigin, HttpError, jsonBody } from "@/lib/http"
import { validProjectName } from "@/lib/image-names"
import { canWrite } from "@/lib/permissions"
import { invalidatePopularCache } from "@/lib/popular"
import { listProjects } from "@/lib/projects"
import { withProjectResource } from "@/lib/resource-locks"

export const dynamic = "force-dynamic"

export async function GET() {
  try {
    const user = await currentUser()
    return NextResponse.json(
      {
        ...(await listProjects(user)),
        registryHost: config.registryHost,
        defaultVisibility: config.defaultVisibility,
        canWrite: canWrite(user),
      },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    return apiError(error)
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request)
    const user = await requireUser()
    if (!canWrite(user))
      throw new HttpError(
        403,
        "Maintainer or administrator access is required.",
      )
    const input = z
      .object({
        name: z
          .string()
          .refine(
            validProjectName,
            "Use a single lowercase project name, e.g. dockyard.",
          ),
        description: z.string().trim().max(MAX_DESCRIPTION_LENGTH).default(""),
        visibility: z.enum(["public", "private"]),
      })
      .parse(await jsonBody(request))
    const project = await withProjectResource(input.name, async (tx) => {
      const [existing] = await tx
        .select({ deletingAt: projects.deletingAt })
        .from(projects)
        .where(eq(projects.name, input.name))
        .limit(1)
      if (existing?.deletingAt)
        throw new HttpError(409, "This project is currently being deleted.")
      const [created] = await tx
        .insert(projects)
        .values(input)
        .onConflictDoUpdate({
          target: projects.name,
          set: {
            ...input,
            deletedAt: null,
            deletingAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            pullCountsResetAt: new Date(),
          },
          setWhere: and(
            isNotNull(projects.deletedAt),
            isNull(projects.deletingAt),
          ),
        })
        .returning()
      return created
    })
    if (!project) throw new HttpError(409, "That project already exists.")
    invalidatePopularCache()
    await audit(user.username, "project.create", input.name, {
      visibility: input.visibility,
    })
    return NextResponse.json(project, { status: 201 })
  } catch (error) {
    return apiError(error)
  }
}
