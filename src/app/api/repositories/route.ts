import { and, eq, isNotNull, isNull } from "drizzle-orm"
import { NextResponse } from "next/server"
import { z } from "zod"

import { audit, currentUser, requireUser } from "@/lib/auth"
import { config } from "@/lib/config"
import { imageTagPulls, projects, repositories } from "@/lib/db/schema"
import { MAX_DESCRIPTION_LENGTH } from "@/lib/description"
import { apiError, assertSameOrigin, HttpError, jsonBody } from "@/lib/http"
import { repositoryIdentity, validImageRepository } from "@/lib/image-names"
import { canWrite, validRepositoryName } from "@/lib/permissions"
import { invalidatePopularCache } from "@/lib/popular"
import {
  invalidateRegistryCatalogCache,
  listRepositories,
} from "@/lib/registry"
import { withImageResource } from "@/lib/resource-locks"

export const dynamic = "force-dynamic"

export async function GET() {
  try {
    const user = await currentUser()
    return NextResponse.json(
      {
        repositories: await listRepositories(user),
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

// Reserve a name and visibility before the first push, so private images are never briefly public.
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
          .refine(validRepositoryName, "Invalid repository name."),
        description: z.string().trim().max(MAX_DESCRIPTION_LENGTH).default(""),
        visibility: z.enum(["public", "private"]),
      })
      .parse(await jsonBody(request))
    const projectName = repositoryIdentity(input.name).projectName
    const created = await withImageResource(input.name, async (tx) => {
      const [previous] = await tx
        .select()
        .from(repositories)
        .where(eq(repositories.name, input.name))
        .limit(1)
      if (previous?.deletingAt)
        throw new HttpError(409, "This image is currently being deleted.")
      if (!validImageRepository(input.name) && !previous?.deletedAt)
        throw new HttpError(
          400,
          "Use exactly project/image, e.g. dockyard/init. Nested or unscoped names are not allowed for new images.",
        )
      if (projectName) {
        await tx
          .insert(projects)
          .values({ name: projectName, visibility: config.defaultVisibility })
          .onConflictDoNothing()
        const [project] = await tx
          .select()
          .from(projects)
          .where(eq(projects.name, projectName))
          .limit(1)
        if (project.deletingAt)
          throw new HttpError(409, "This project is currently being deleted.")
        if (project.deletedAt)
          throw new HttpError(
            409,
            "This project was deleted. Recreate the project before adding an image.",
          )
        if (project.visibility === "private" && input.visibility === "public")
          throw new HttpError(
            400,
            "Images in a private project must be private.",
          )
      }
      const [image] = await tx
        .insert(repositories)
        .values(input)
        .onConflictDoUpdate({
          target: repositories.name,
          set: {
            ...input,
            deletedAt: null,
            deletingAt: null,
            updatedAt: new Date(),
            pullCountsResetAt: new Date(),
          },
          setWhere: and(
            isNotNull(repositories.deletedAt),
            isNull(repositories.deletingAt),
          ),
        })
        .returning()
      if (image && previous?.deletedAt)
        await tx
          .delete(imageTagPulls)
          .where(eq(imageTagPulls.repositoryName, input.name))
      return image
    })
    if (!created)
      throw new HttpError(
        409,
        "This repository is already configured. Edit it from its detail page.",
      )
    invalidateRegistryCatalogCache(input.name)
    invalidatePopularCache()
    await audit(user.username, "repository.create", input.name, {
      visibility: input.visibility,
    })
    return NextResponse.json(created, { status: 201 })
  } catch (error) {
    return apiError(error)
  }
}
