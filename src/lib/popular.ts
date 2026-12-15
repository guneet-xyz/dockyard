import { config } from "./config"
import { summarizeProjects } from "./projects"
import { listRepositoriesWithContext } from "./registry"
import type { PopularOverview, Project, Repository } from "./types"

export const POPULAR_PROJECT_LIMIT = 6
export const POPULAR_IMAGE_LIMIT = 8
export const POPULAR_CACHE_TTL_MS = 30_000

type PendingPopular = {
  promise: Promise<PopularOverview>
  invalidated: boolean
}

let popularCache: { overview: PopularOverview; expiresAt: number } | null = null
let popularPending: PendingPopular | null = null

export function invalidatePopularCache() {
  popularCache = null
  if (popularPending) {
    popularPending.invalidated = true
    popularPending = null
  }
}

function byPopularity(
  a: { name: string; pullCount: number; tagCount: number },
  b: { name: string; pullCount: number; tagCount: number },
) {
  return (
    b.pullCount - a.pullCount ||
    b.tagCount - a.tagCount ||
    a.name.localeCompare(b.name)
  )
}

// Inputs must come from the anonymous view so private images never contribute pulls.
export function rankPopular(
  projects: Project[],
  images: Repository[],
  limits = { projects: POPULAR_PROJECT_LIMIT, images: POPULAR_IMAGE_LIMIT },
) {
  const publicProjects = projects.filter(
    (project) => project.visibility === "public" && project.imageCount > 0,
  )
  const publicImages = images.filter(
    (image) => image.visibility === "public" && image.tagCount > 0,
  )
  return {
    projects: [...publicProjects].sort(byPopularity).slice(0, limits.projects),
    images: [...publicImages].sort(byPopularity).slice(0, limits.images),
    publicProjectCount: publicProjects.length,
    publicImageCount: publicImages.length,
    publicPullCount: publicImages.reduce(
      (sum, image) => sum + image.pullCount,
      0,
    ),
  }
}

async function computePopularPublic(): Promise<PopularOverview> {
  const {
    repositories: images,
    projects: rows,
    logos,
  } = await listRepositoriesWithContext(null)
  return {
    ...rankPopular(summarizeProjects(rows, images, null, logos), images),
    registryHost: config.registryHost,
  }
}

export async function popularPublic(): Promise<PopularOverview> {
  if (popularCache && popularCache.expiresAt > Date.now())
    return popularCache.overview
  if (popularPending) return popularPending.promise
  const entry: PendingPopular = {
    invalidated: false,
    promise: undefined as unknown as Promise<PopularOverview>,
  }
  entry.promise = computePopularPublic()
    .then((overview) => {
      if (!entry.invalidated) {
        popularCache = {
          overview,
          expiresAt: Date.now() + POPULAR_CACHE_TTL_MS,
        }
      }
      return overview
    })
    .finally(() => {
      if (popularPending === entry) popularPending = null
    })
  popularPending = entry
  return entry.promise
}
