import { NextResponse } from "next/server"
import { z } from "zod"

import { audit, currentUser, requireUser } from "@/lib/auth"
import { repositories } from "@/lib/db/schema"
import { apiError, assertSameOrigin, HttpError, jsonBody } from "@/lib/http"
import { logoReferences } from "@/lib/logo-references"
import { canWrite } from "@/lib/permissions"
import { invalidatePopularCache } from "@/lib/popular"
import { imagePullCounts } from "@/lib/pull-counts"
import {
  deleteManifest,
  imageTag,
  invalidateRegistryCatalogCache,
  listTags,
  readableRepository,
  repositoryPath,
} from "@/lib/registry"
import { deleteImageRepository } from "@/lib/resource-deletion"
import { withImageResource } from "@/lib/resource-locks"
import { resourceSettingsSchema } from "@/lib/resource-settings"

type Context = { params: Promise<{ name: string[] }> }
export const dynamic = "force-dynamic"

export async function GET(request: Request, context: Context) {
  try {
    const name = (await context.params).name.join("/")
    const user = await currentUser()
    const metadata = await readableRepository(name, user)
    const pulls = await imagePullCounts(name)
    const logos = await logoReferences()
    const tags = await listTags(name)
    const query = new URL(request.url).searchParams
    const page = Math.max(1, Number(query.get("page")) || 1)
    const search = query.get("search") ?? ""
    const filtered = tags
      .filter((tag) => tag.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => {
        if (a === "latest") return -1
        if (b === "latest") return 1
        return b.localeCompare(a, undefined, { numeric: true })
      })
    const selected = filtered.slice((page - 1) * 10, page * 10)
    const images = []
    for (let i = 0; i < selected.length; i += 4)
      images.push(
        ...(await Promise.all(
          selected
            .slice(i, i + 4)
            .map((tag) => imageTag(name, tag, pulls.byTag.get(tag) ?? 0)),
        )),
      )
    return NextResponse.json(
      {
        repository: {
          ...metadata,
          tagCount: tags.length,
          tags,
          pullCount: pulls.total,
          logoUrl: logos.get(`image:${name}`) ?? null,
        },
        images,
        total: filtered.length,
        page,
        canWrite: canWrite(user),
      },
      { headers: { "Cache-Control": "no-store" } },
    )
  } catch (error) {
    return apiError(error)
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    assertSameOrigin(request)
    const user = await requireUser()
    if (!canWrite(user))
      throw new HttpError(
        403,
        "Maintainer or administrator access is required.",
      )
    const name = (await context.params).name.join("/")
    repositoryPath(name)
    const input = resourceSettingsSchema.parse(await jsonBody(request))
    await withImageResource(name, async (tx) => {
      const current = await readableRepository(name, user, tx)
      if (current.deleting || current.deletingAt)
        throw new HttpError(409, "This image is currently being deleted.")
      if (
        current.projectVisibility === "private" &&
        input.visibility === "public"
      )
        throw new HttpError(400, "Images in a private project must be private.")
      await tx
        .insert(repositories)
        .values({ name, visibility: current.visibility, ...input })
        .onConflictDoUpdate({
          target: repositories.name,
          set: { ...input, updatedAt: new Date() },
        })
    })
    invalidatePopularCache()
    await audit(user.username, "repository.update", name, {
      visibility: input.visibility,
    })
    return NextResponse.json({ ok: true })
  } catch (error) {
    return apiError(error)
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    assertSameOrigin(request)
    const user = await requireUser()
    if (!canWrite(user))
      throw new HttpError(
        403,
        "Maintainer or administrator access is required.",
      )
    const name = (await context.params).name.join("/")
    repositoryPath(name)
    const input = z
      .union([
        z.object({ digest: z.string() }).strict(),
        z.object({ confirmName: z.string() }).strict(),
      ])
      .parse(await jsonBody(request))
    if ("confirmName" in input) {
      if (input.confirmName !== name)
        throw new HttpError(
          400,
          "Type the exact image path to confirm deletion.",
        )
      return NextResponse.json(await deleteImageRepository(name, user), {
        headers: { "Cache-Control": "no-store" },
      })
    }
    await withImageResource(
      name,
      async (tx) => {
        const current = await readableRepository(name, user, tx)
        if (current.deleting || current.deletingAt)
          throw new HttpError(409, "This image is currently being deleted.")
      },
      false,
    )
    await deleteManifest(name, input.digest)
    invalidateRegistryCatalogCache(name)
    invalidatePopularCache()
    await audit(user.username, "image.delete", name, { digest: input.digest })
    return NextResponse.json({ ok: true })
  } catch (error) {
    return apiError(error)
  }
}
