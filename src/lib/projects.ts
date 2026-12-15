import { eq } from "drizzle-orm"

import { config } from "./config"
import { db, type DatabaseExecutor } from "./db"
import { projects } from "./db/schema"
import { HttpError } from "./http"
import { validProjectName } from "./image-names"
import { canRead } from "./permissions"
import { listRepositoriesWithContext } from "./registry"
import type { Project, Repository, SessionUser } from "./types"

export async function projectMetadata(
  name: string,
  connection: DatabaseExecutor = db(),
) {
  if (!validProjectName(name)) throw new HttpError(400, "Invalid project name.")
  const [project] = await connection
    .select()
    .from(projects)
    .where(eq(projects.name, name))
    .limit(1)
  return project
}

export function summarizeProjects(
  rows: {
    name: string
    description: string
    visibility: "public" | "private"
    updatedAt: Date
    deletedAt?: Date | null
  }[],
  images: Repository[],
  user: SessionUser | null,
  logos = new Map<string, string>(),
) {
  const byName = new Map<string, Project>()
  const hidden = new Set(
    rows
      .filter((row) => row.deletedAt || !canRead(user, row.visibility))
      .map((row) => row.name),
  )
  for (const row of rows) {
    if (!row.deletedAt && canRead(user, row.visibility))
      byName.set(row.name, {
        name: row.name,
        description: row.description,
        logoUrl: logos.get(`project:${row.name}`) ?? null,
        visibility: row.visibility,
        updatedAt: row.updatedAt.toISOString(),
        imageCount: 0,
        tagCount: 0,
        pullCount: 0,
      })
  }
  for (const image of images) {
    if (!image.projectName || hidden.has(image.projectName)) continue
    let project = byName.get(image.projectName)
    if (!project) {
      project = {
        name: image.projectName,
        description: "",
        logoUrl: logos.get(`project:${image.projectName}`) ?? null,
        visibility: image.projectVisibility ?? config.defaultVisibility,
        updatedAt: image.updatedAt,
        imageCount: 0,
        tagCount: 0,
        pullCount: 0,
      }
      if (!canRead(user, project.visibility)) continue
      byName.set(project.name, project)
    }
    project.imageCount++
    project.tagCount += image.tagCount
    project.pullCount += image.pullCount
    if (
      image.updatedAt &&
      (!project.updatedAt || image.updatedAt > project.updatedAt)
    )
      project.updatedAt = image.updatedAt
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function listProjects(
  user: SessionUser | null,
  connection: DatabaseExecutor = db(),
) {
  const {
    repositories: images,
    projects: rows,
    logos,
  } = await listRepositoriesWithContext(user, connection)
  return {
    projects: summarizeProjects(rows, images, user, logos),
    ungroupedCount: images.filter((image) => !image.projectName).length,
  }
}

export async function readableProject(
  name: string,
  user: SessionUser | null,
  connection: DatabaseExecutor = db(),
) {
  if (!validProjectName(name)) throw new HttpError(400, "Invalid project name.")
  const {
    repositories: images,
    projects: rows,
    logos,
  } = await listRepositoriesWithContext(user, connection, false, name)
  const metadata = rows.find((row) => row.name === name)
  if (metadata && (metadata.deletedAt || !canRead(user, metadata.visibility)))
    throw new HttpError(404, "Project not found.")
  const [project] = summarizeProjects(
    metadata ? [metadata] : [],
    images,
    user,
    logos,
  )
  if (!project) throw new HttpError(404, "Project not found.")
  return { project, images }
}
