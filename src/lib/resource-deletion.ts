import { and, eq, isNotNull } from "drizzle-orm"

import { config } from "./config"
import { db, type DatabaseExecutor } from "./db"
import { auditEvents, projects, repositories, resourceLogos } from "./db/schema"
import { isDeletionActive } from "./deletion-state"
import { HttpError } from "./http"
import { repositoryIdentity, validProjectName } from "./image-names"
import { canWrite } from "./permissions"
import { invalidatePopularCache } from "./popular"
import { projectMetadata } from "./projects"
import {
  deleteManifest,
  invalidateRegistryCatalogCache,
  listRepositories,
  listTags,
  registryRequest,
  repositoryExists,
  repositoryMetadata,
  repositoryPath,
} from "./registry"
import { withImageResource, withProjectResource } from "./resource-locks"
import type { SessionUser } from "./types"

export async function deleteTaggedManifests(
  name: string,
  connection: DatabaseExecutor,
  onDeleted: () => void,
) {
  let tags: string[]
  try {
    tags = await listTags(name, connection)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return
    throw error
  }
  // Resolve every tag before deleting anything. Alias tags share one digest.
  const digests = new Set<string>()
  for (let i = 0; i < tags.length; i += 4) {
    const batch = await Promise.all(
      tags.slice(i, i + 4).map(async (tag) => {
        try {
          const response = await registryRequest(
            `/v2/${repositoryPath(name)}/manifests/${encodeURIComponent(tag)}`,
            name,
            "HEAD",
          )
          const digest = response.headers.get("Docker-Content-Digest")
          if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
            throw new HttpError(
              502,
              "The registry returned an invalid manifest digest.",
            )
          return digest
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return null
          throw error
        }
      }),
    )
    for (const digest of batch) if (digest) digests.add(digest)
  }
  for (const digest of digests) {
    try {
      await deleteManifest(name, digest)
      onDeleted()
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error
    }
  }
  try {
    if ((await listTags(name, connection)).length)
      throw new HttpError(
        409,
        "New tags appeared during deletion. Pause pushes and retry.",
      )
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) throw error
  }
}

async function retireImage(
  connection: DatabaseExecutor,
  name: string,
  deletedAt: Date,
) {
  const meta = await repositoryMetadata(name, connection)
  await connection
    .insert(repositories)
    .values({
      name,
      description: meta.description,
      visibility: meta.visibility,
      deletedAt,
      deletingAt: null,
      updatedAt: deletedAt,
    })
    .onConflictDoUpdate({
      target: repositories.name,
      set: { deletedAt, deletingAt: null, updatedAt: deletedAt },
    })
  await connection
    .delete(resourceLogos)
    .where(and(eq(resourceLogos.kind, "image"), eq(resourceLogos.name, name)))
}

async function releaseDeletionLease(
  kind: "image" | "project",
  name: string,
  ownedLease: Date,
  actor: SessionUser,
  deletedManifests: number,
) {
  try {
    const release = async (tx: DatabaseExecutor) => {
      if (kind === "project") {
        await tx
          .update(projects)
          .set({ deletingAt: null })
          .where(
            and(eq(projects.name, name), eq(projects.deletingAt, ownedLease)),
          )
      } else {
        await tx
          .update(repositories)
          .set({ deletingAt: null })
          .where(
            and(
              eq(repositories.name, name),
              eq(repositories.deletingAt, ownedLease),
            ),
          )
      }
      if (deletedManifests > 0) {
        await tx.insert(auditEvents).values({
          actor: actor.username,
          action: `${kind === "project" ? "project" : "repository"}.delete_failed`,
          target: name,
          details: { deletedManifests },
        })
      }
    }
    if (kind === "project") await withProjectResource(name, release)
    else await withImageResource(name, release)
    return deletedManifests > 0
  } catch (cleanupError) {
    console.error("Could not finalize incomplete deletion", cleanupError)
    return false
  }
}

async function reportPartialFailure(
  actor: SessionUser,
  action: string,
  name: string,
  deletedManifests: number,
  error: unknown,
  auditRecorded: boolean,
): Promise<never> {
  if (deletedManifests) {
    if (!auditRecorded) {
      try {
        await db()
          .insert(auditEvents)
          .values({
            actor: actor.username,
            action: `${action}_failed`,
            target: name,
            details: { deletedManifests },
          })
      } catch (auditError) {
        console.error("Could not record incomplete deletion", auditError)
      }
    }
    throw new HttpError(
      error instanceof HttpError ? error.status : 502,
      "Deletion did not finish. Some manifests were already removed; metadata and visibility were retained. Pause pushes and retry.",
    )
  }
  throw error
}

export async function deleteImageRepository(name: string, actor: SessionUser) {
  if (!actor.enabled || !canWrite(actor))
    throw new HttpError(403, "Maintainer or administrator access is required.")
  repositoryPath(name)
  let deletedManifests = 0
  let completed = false
  let leaseAt: Date | null = null
  try {
    // Phase 1: mark deletingAt in a short locked transaction (zero HTTP).
    let existsInRegistry = false
    const acquireLease = async () =>
      withImageResource(name, async (tx) => {
        const now = new Date()
        const metadata = await repositoryMetadata(name, tx)
        if (isDeletionActive(metadata.deletingAt, now))
          throw new HttpError(409, "This image is already being deleted.")
        if (!metadata.configured && !existsInRegistry) return null
        await tx
          .insert(repositories)
          .values({
            name,
            description: metadata.description,
            visibility: metadata.visibility,
            deletingAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: repositories.name,
            set: { deletingAt: now, updatedAt: now },
          })
        return now
      })

    leaseAt = await acquireLease()
    if (!leaseAt) {
      if (!(await repositoryExists(name)))
        throw new HttpError(404, "Image not found.")
      existsInRegistry = true
      leaseAt = await acquireLease()
      if (!leaseAt) throw new HttpError(404, "Image not found.")
    }

    // Phase 2: remove Distribution manifests outside any DB transaction or lock.
    await deleteTaggedManifests(name, db(), () => deletedManifests++)

    // Phase 3: retire metadata and remove logos in a short locked transaction.
    const activeLease = leaseAt
    const result = await withImageResource(name, async (tx) => {
      const [row] = await tx
        .select({ deletingAt: repositories.deletingAt })
        .from(repositories)
        .where(eq(repositories.name, name))
        .limit(1)
      const current = await repositoryMetadata(name, tx)
      const projectName = repositoryIdentity(name).projectName
      const parentProject = projectName
        ? await projectMetadata(projectName, tx)
        : undefined
      if (
        row?.deletingAt?.getTime() !== activeLease.getTime() ||
        current.deletingAt?.getTime() !== activeLease.getTime() ||
        parentProject?.deletingAt != null
      )
        throw new HttpError(
          409,
          "Deletion lease was lost to another operation. Retry deletion.",
        )
      await retireImage(tx, name, new Date())
      await tx.insert(auditEvents).values({
        actor: actor.username,
        action: "repository.delete",
        target: name,
        details: { deletedManifests },
      })
      return { ok: true, deletedManifests }
    })
    leaseAt = null
    completed = true
    return result
  } catch (error) {
    const auditRecorded = leaseAt
      ? await releaseDeletionLease(
          "image",
          name,
          leaseAt,
          actor,
          deletedManifests,
        )
      : false
    return reportPartialFailure(
      actor,
      "repository.delete",
      name,
      deletedManifests,
      error,
      auditRecorded,
    )
  } finally {
    if (completed || deletedManifests > 0) {
      invalidateRegistryCatalogCache(name)
      invalidatePopularCache()
    }
  }
}

export async function deleteProject(name: string, actor: SessionUser) {
  if (!actor.enabled || !canWrite(actor))
    throw new HttpError(403, "Maintainer or administrator access is required.")
  if (!validProjectName(name)) throw new HttpError(400, "Invalid project name.")
  let deletedManifests = 0
  let completed = false
  let leaseAt: Date | null = null
  try {
    // Phase 1: mark deletingAt in a short locked transaction (zero HTTP).
    let existsInRegistry = false
    const acquireLease = async () =>
      withProjectResource(name, async (tx) => {
        const now = new Date()
        const metadata = await projectMetadata(name, tx)
        if (isDeletionActive(metadata?.deletingAt, now))
          throw new HttpError(409, "This project is already being deleted.")
        const activeChildDeletions = await tx
          .select({
            name: repositories.name,
            deletingAt: repositories.deletingAt,
          })
          .from(repositories)
          .where(isNotNull(repositories.deletingAt))
        if (
          activeChildDeletions.some(
            (row) =>
              repositoryIdentity(row.name).projectName === name &&
              isDeletionActive(row.deletingAt, now),
          )
        )
          throw new HttpError(
            409,
            "An image in this project is currently being deleted.",
          )
        if (!metadata && !existsInRegistry) return null
        await tx
          .insert(projects)
          .values({
            name,
            description: metadata?.description ?? "",
            visibility: metadata?.visibility ?? config.defaultVisibility,
            deletingAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: projects.name,
            set: { deletingAt: now, updatedAt: now },
          })
        return now
      })

    leaseAt = await acquireLease()
    if (!leaseAt) {
      const discovered = await listRepositories(actor, db(), true, name)
      if (!discovered.length) throw new HttpError(404, "Project not found.")
      existsInRegistry = true
      leaseAt = await acquireLease()
      if (!leaseAt) throw new HttpError(404, "Project not found.")
    }

    // Phase 2: enumerate and remove Distribution manifests outside any DB transaction or lock.
    const images = await listRepositories(actor, db(), true, name)
    for (const image of images)
      await deleteTaggedManifests(image.name, db(), () => deletedManifests++)
    const remaining = await listRepositories(actor, db(), true, name)
    if (remaining.some((image) => image.tagCount))
      throw new HttpError(
        409,
        "New tags appeared during deletion. Pause pushes and retry.",
      )

    // Phase 3: retire project, child images, and logos in a short locked transaction.
    const activeLease = leaseAt
    const result = await withProjectResource(name, async (tx) => {
      const now = new Date()
      const metadata = await projectMetadata(name, tx)
      if (metadata?.deletingAt?.getTime() !== activeLease.getTime())
        throw new HttpError(
          409,
          "Deletion lease was lost to another operation. Retry deletion.",
        )
      const dbRepos = await tx
        .select({
          name: repositories.name,
          deletingAt: repositories.deletingAt,
        })
        .from(repositories)
      const projectDbRepos = dbRepos.filter(
        (row) => repositoryIdentity(row.name).projectName === name,
      )
      if (
        projectDbRepos.some(
          (row) =>
            row.deletingAt != null &&
            (isDeletionActive(row.deletingAt, now) ||
              row.deletingAt.getTime() >= activeLease.getTime()),
        )
      )
        throw new HttpError(
          409,
          "An image in this project is currently being deleted.",
        )
      const imageNames = [
        ...new Set([
          ...images.map((image) => image.name),
          ...remaining.map((image) => image.name),
          ...projectDbRepos.map((row) => row.name),
        ]),
      ]
      for (const imageName of imageNames) await retireImage(tx, imageName, now)
      await tx
        .insert(projects)
        .values({
          name,
          description: metadata.description,
          visibility: metadata.visibility,
          deletedAt: now,
          deletingAt: null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: projects.name,
          set: { deletedAt: now, deletingAt: null, updatedAt: now },
        })
      await tx
        .delete(resourceLogos)
        .where(
          and(eq(resourceLogos.kind, "project"), eq(resourceLogos.name, name)),
        )
      await tx.insert(auditEvents).values({
        actor: actor.username,
        action: "project.delete",
        target: name,
        details: { deletedImages: imageNames.length, deletedManifests },
      })
      return { ok: true, deletedImages: imageNames.length, deletedManifests }
    })
    leaseAt = null
    completed = true
    return result
  } catch (error) {
    const auditRecorded = leaseAt
      ? await releaseDeletionLease(
          "project",
          name,
          leaseAt,
          actor,
          deletedManifests,
        )
      : false
    return reportPartialFailure(
      actor,
      "project.delete",
      name,
      deletedManifests,
      error,
      auditRecorded,
    )
  } finally {
    if (completed || deletedManifests > 0) {
      invalidateRegistryCatalogCache()
      invalidatePopularCache()
    }
  }
}
