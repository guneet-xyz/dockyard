import { eq } from "drizzle-orm"

import { config } from "./config"
import { db, type DatabaseExecutor } from "./db"
import { projects, repositories } from "./db/schema"
import { HttpError } from "./http"
import { effectiveVisibility, repositoryIdentity } from "./image-names"
import { logoReferences } from "./logo-references"
import { canRead, validRepositoryName } from "./permissions"
import { repositoryPullTotals } from "./pull-counts"
import { INTERNAL_REGISTRY_USER_AGENT } from "./registry-events"
import {
  serviceRegistryToken,
  serviceRepositoryPullTokens,
} from "./registry-token"
import type { ImageTag, Repository, SessionUser } from "./types"

export const REGISTRY_CATALOG_CACHE_TTL_MS = 30_000
export const REGISTRY_TAG_CACHE_MAX_ENTRIES = 10_000
const TAG_FETCH_CONCURRENCY = 8

type PendingEntry<T> = {
  promise: Promise<T>
  invalidated: boolean
}

let catalogCache: { names: string[]; expiresAt: number } | null = null
let catalogPending: PendingEntry<string[]> | null = null

// User-independent raw Distribution tag lists per repository; `null` records a 404
// (for example a reserved repository with no pushed manifests yet).
const tagSummaryCache = new Map<
  string,
  { tags: string[] | null; expiresAt: number }
>()
const tagSummaryPending = new Map<string, PendingEntry<string[] | null>>()

export function invalidateRegistryCatalogCache(repositoryName?: string) {
  catalogCache = null
  if (catalogPending) {
    catalogPending.invalidated = true
    catalogPending = null
  }
  if (repositoryName !== undefined) {
    tagSummaryCache.delete(repositoryName)
    const pending = tagSummaryPending.get(repositoryName)
    if (pending) {
      pending.invalidated = true
      tagSummaryPending.delete(repositoryName)
    }
    return
  }
  tagSummaryCache.clear()
  for (const pending of tagSummaryPending.values()) pending.invalidated = true
  tagSummaryPending.clear()
}

function setTagSummaryCache(name: string, tags: string[] | null) {
  const now = Date.now()
  tagSummaryCache.delete(name)
  if (tagSummaryCache.size >= REGISTRY_TAG_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of tagSummaryCache) {
      if (entry.expiresAt <= now) tagSummaryCache.delete(key)
    }
  }
  while (tagSummaryCache.size >= REGISTRY_TAG_CACHE_MAX_ENTRIES) {
    const oldest = tagSummaryCache.keys().next().value
    if (oldest === undefined) break
    tagSummaryCache.delete(oldest)
  }
  tagSummaryCache.set(name, {
    tags,
    expiresAt: now + REGISTRY_CATALOG_CACHE_TTL_MS,
  })
}

const acceptedManifests = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ")

type Descriptor = {
  digest: string
  size: number
  platform?: { os: string; architecture: string; variant?: string }
}
type Manifest = {
  mediaType: string
  config?: Descriptor
  layers?: Descriptor[]
  manifests?: Descriptor[]
}

export function repositoryPath(name: string) {
  if (!validRepositoryName(name))
    throw new HttpError(400, "Invalid repository name.")
  return name.split("/").map(encodeURIComponent).join("/")
}

export async function registryRequest(
  path: string,
  name?: string,
  method = "GET",
  token?: string,
) {
  const access = name
    ? [
        {
          type: "repository",
          name,
          actions: ["pull", ...(method === "DELETE" ? ["delete"] : [])],
        },
      ]
    : [{ type: "registry", name: "catalog", actions: ["*"] }]
  const bearer = token ?? (await serviceRegistryToken(access))
  let response: Response
  try {
    response = await fetch(`${config.registryUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: acceptedManifests,
        "User-Agent": INTERNAL_REGISTRY_USER_AGENT,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    })
  } catch {
    throw new HttpError(
      503,
      "The registry is unavailable. Check that the registry service is running.",
    )
  }
  if (response.status === 404)
    throw new HttpError(404, "Repository or image not found.")
  if (!response.ok) {
    console.error("Registry error", response.status, path)
    throw new HttpError(
      502,
      "The registry rejected the request. Check the registry configuration.",
    )
  }
  return response
}

async function paginatedList(
  path: string,
  field: "repositories" | "tags",
  name?: string,
  token?: string,
): Promise<string[]> {
  const values: string[] = []
  let last: string | undefined
  // Pagination is based on the last name rather than following an untrusted Link URL.
  for (let page = 0; page < 1000; page++) {
    const response = await registryRequest(
      `${path}?n=1000${last ? `&last=${encodeURIComponent(last)}` : ""}`,
      name,
      "GET",
      token,
    )
    const data = await response.json()
    const entries: string[] = data[field] ?? []
    values.push(...entries)
    if (entries.length < 1000) return values
    const next = entries.at(-1)
    if (!next || next === last)
      throw new HttpError(502, "Invalid registry pagination.")
    last = next
  }
  throw new HttpError(502, "Registry listing exceeded the page limit.")
}

async function catalogNames(bypassCache = false): Promise<string[]> {
  if (bypassCache) return paginatedList("/v2/_catalog", "repositories")
  if (catalogCache && catalogCache.expiresAt > Date.now())
    return catalogCache.names
  if (catalogPending) return catalogPending.promise
  const entry: PendingEntry<string[]> = {
    invalidated: false,
    promise: undefined as unknown as Promise<string[]>,
  }
  entry.promise = paginatedList("/v2/_catalog", "repositories")
    .then((names) => {
      if (!entry.invalidated) {
        catalogCache = {
          names,
          expiresAt: Date.now() + REGISTRY_CATALOG_CACHE_TTL_MS,
        }
      }
      return names
    })
    .finally(() => {
      if (catalogPending === entry) catalogPending = null
    })
  catalogPending = entry
  return entry.promise
}

async function rawTagList(
  name: string,
  token?: string,
): Promise<string[] | null> {
  try {
    return await paginatedList(
      `/v2/${repositoryPath(name)}/tags/list`,
      "tags",
      name,
      token,
    )
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null
    throw error
  }
}

async function cachedTagSummaries(
  names: string[],
  bypassCache = false,
): Promise<Map<string, string[] | null>> {
  const resolved = new Map<string, string[] | null>()
  if (!names.length) return resolved
  if (bypassCache) {
    const tokens = await serviceRepositoryPullTokens(names)
    for (let i = 0; i < names.length; i += TAG_FETCH_CONCURRENCY) {
      const batch = await Promise.all(
        names
          .slice(i, i + TAG_FETCH_CONCURRENCY)
          .map(
            async (name) =>
              [name, await rawTagList(name, tokens.get(name))] as const,
          ),
      )
      for (const [name, tags] of batch) resolved.set(name, tags)
    }
    return resolved
  }

  const now = Date.now()
  const awaited: Array<{ name: string; promise: Promise<string[] | null> }> = []
  const toFetch: Array<{
    name: string
    entry: PendingEntry<string[] | null>
    resolve: (tags: string[] | null) => void
    reject: (error: unknown) => void
  }> = []

  for (const name of names) {
    const cached = tagSummaryCache.get(name)
    if (cached && cached.expiresAt > now) {
      tagSummaryCache.delete(name)
      tagSummaryCache.set(name, cached)
      resolved.set(name, cached.tags)
      continue
    }
    if (cached) tagSummaryCache.delete(name)

    const pending = tagSummaryPending.get(name)
    if (pending) {
      awaited.push({ name, promise: pending.promise })
      continue
    }

    let resolve!: (tags: string[] | null) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<string[] | null>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Prevent unhandled rejections if a sibling fails first in Promise.all.
    promise.catch(() => {})
    const entry: PendingEntry<string[] | null> = {
      promise,
      invalidated: false,
    }
    tagSummaryPending.set(name, entry)
    awaited.push({ name, promise })
    toFetch.push({ name, entry, resolve, reject })
  }

  if (toFetch.length > 0) {
    void (async () => {
      try {
        const tokens = await serviceRepositoryPullTokens(
          toFetch.map((item) => item.name),
        )
        // Bounded concurrency prevents a large catalog from exhausting the registry.
        for (let i = 0; i < toFetch.length; i += TAG_FETCH_CONCURRENCY) {
          await Promise.all(
            toFetch.slice(i, i + TAG_FETCH_CONCURRENCY).map(async (item) => {
              try {
                const tags = await rawTagList(item.name, tokens.get(item.name))
                if (!item.entry.invalidated) setTagSummaryCache(item.name, tags)
                if (tagSummaryPending.get(item.name) === item.entry)
                  tagSummaryPending.delete(item.name)
                item.resolve(tags)
              } catch (error) {
                if (tagSummaryPending.get(item.name) === item.entry)
                  tagSummaryPending.delete(item.name)
                item.reject(error)
              }
            }),
          )
        }
      } catch (error) {
        for (const item of toFetch) {
          if (tagSummaryPending.get(item.name) === item.entry)
            tagSummaryPending.delete(item.name)
          item.reject(error)
        }
      }
    })()
  }

  if (awaited.length > 0) {
    const settled = await Promise.all(
      awaited.map(async ({ name, promise }) => [name, await promise] as const),
    )
    for (const [name, tags] of settled) resolved.set(name, tags)
  }
  return resolved
}

export async function repositoryMetadata(
  name: string,
  connection: DatabaseExecutor = db(),
) {
  repositoryPath(name)
  const identity = repositoryIdentity(name)
  const [metadata, project] = await Promise.all([
    connection
      .select()
      .from(repositories)
      .where(eq(repositories.name, name))
      .limit(1)
      .then((rows) => rows[0]),
    identity.projectName
      ? connection
          .select()
          .from(projects)
          .where(eq(projects.name, identity.projectName))
          .limit(1)
          .then((rows) => rows[0])
      : Promise.resolve(undefined),
  ])
  const deletingAt =
    metadata?.deletingAt && project?.deletingAt
      ? metadata.deletingAt > project.deletingAt
        ? metadata.deletingAt
        : project.deletingAt
      : (metadata?.deletingAt ?? project?.deletingAt ?? null)
  return {
    name,
    ...identity,
    configured: Boolean(metadata),
    deleted: Boolean(metadata?.deletedAt || project?.deletedAt),
    deleting: Boolean(deletingAt),
    deletingAt,
    projectVisibility: project?.visibility ?? null,
    visibility: effectiveVisibility(
      metadata?.visibility,
      project?.visibility,
      config.defaultVisibility,
    ),
    description: metadata?.description ?? "",
    updatedAt: metadata?.updatedAt?.toISOString() ?? null,
  }
}

export async function repositoryExists(name: string) {
  try {
    await registryRequest(`/v2/${repositoryPath(name)}/tags/list?n=1`, name)
    return true
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return false
    throw error
  }
}

export async function readableRepository(
  name: string,
  user: SessionUser | null,
  connection: DatabaseExecutor = db(),
) {
  const metadata = await repositoryMetadata(name, connection)
  // Do not disclose existence of private repositories to guests.
  if (metadata.deleted || !canRead(user, metadata.visibility))
    throw new HttpError(404, "Repository not found.")
  return metadata
}

export async function listTags(
  name: string,
  connection: DatabaseExecutor = db(),
) {
  try {
    return await paginatedList(
      `/v2/${repositoryPath(name)}/tags/list`,
      "tags",
      name,
    )
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      const [reserved] = await connection
        .select({ name: repositories.name })
        .from(repositories)
        .where(eq(repositories.name, name))
        .limit(1)
      if (reserved) return []
    }
    throw error
  }
}

export type RepositoryListingContext = {
  repositories: Repository[]
  projects: (typeof projects.$inferSelect)[]
  logos: Map<string, string>
}

export async function listRepositoriesWithContext(
  user: SessionUser | null,
  connection: DatabaseExecutor = db(),
  includeDeleted = false,
  projectName?: string,
  options?: { bypassCache?: boolean },
): Promise<RepositoryListingContext> {
  const bypassCache = options?.bypassCache ?? includeDeleted
  const [names, metadata, projectRows, pullTotals, logos] = await Promise.all([
    catalogNames(bypassCache),
    connection.select().from(repositories),
    connection.select().from(projects),
    repositoryPullTotals(connection),
    logoReferences(connection),
  ])
  const byName = new Map(metadata.map((repo) => [repo.name, repo]))
  const byProject = new Map(
    projectRows.map((project) => [project.name, project]),
  )
  const visible = [...new Set([...names, ...metadata.map((repo) => repo.name)])]
    .sort()
    .filter((name) => {
      const identity = repositoryIdentity(name)
      // Project operations must not enumerate tags in unrelated namespaces.
      if (projectName !== undefined && identity.projectName !== projectName)
        return false
      const meta = byName.get(name)
      const project = byProject.get(identity.projectName ?? "")
      return (
        (includeDeleted || (!meta?.deletedAt && !project?.deletedAt)) &&
        canRead(
          user,
          effectiveVisibility(
            meta?.visibility,
            project?.visibility,
            config.defaultVisibility,
          ),
        )
      )
    })
  const tagSummaries = await cachedTagSummaries(visible, bypassCache)
  const results: Repository[] = visible.map((name) => {
    const meta = byName.get(name)
    const identity = repositoryIdentity(name)
    const project = byProject.get(identity.projectName ?? "")
    const rawTags = tagSummaries.get(name)
    if (rawTags === null || rawTags === undefined) {
      if (!meta) throw new HttpError(404, "Repository or image not found.")
    }
    const tags = rawTags ? [...rawTags] : []
    return {
      name,
      ...identity,
      projectVisibility: project?.visibility ?? null,
      tags,
      tagCount: tags.length,
      pullCount: pullTotals.get(name) ?? 0,
      visibility: effectiveVisibility(
        meta?.visibility,
        project?.visibility,
        config.defaultVisibility,
      ),
      description: meta?.description ?? "",
      logoUrl: logos.get(`image:${name}`) ?? null,
      updatedAt: meta?.updatedAt?.toISOString() ?? null,
    }
  })
  return { repositories: results, projects: projectRows, logos }
}

export async function listRepositories(
  user: SessionUser | null,
  connection: DatabaseExecutor = db(),
  includeDeleted = false,
  projectName?: string,
): Promise<Repository[]> {
  return (
    await listRepositoriesWithContext(
      user,
      connection,
      includeDeleted,
      projectName,
    )
  ).repositories
}

export async function imageTag(
  name: string,
  tag: string,
  pullCount = 0,
): Promise<ImageTag> {
  const path = repositoryPath(name)
  const response = await registryRequest(
    `/v2/${path}/manifests/${encodeURIComponent(tag)}`,
    name,
  )
  const manifest: Manifest = await response.json()
  const digest = response.headers.get("Docker-Content-Digest") ?? ""
  const base = {
    name: tag,
    digest,
    created: null,
    mediaType: manifest.mediaType,
    pullCount,
  }
  if (manifest.manifests) {
    // Descriptor sizes are manifest sizes, not image sizes; inspect child manifests.
    let size = 0
    const platforms: string[] = []
    for (const descriptor of manifest.manifests) {
      if (descriptor.platform?.os === "unknown") continue // OCI attestation, not an image.
      const child: Manifest = await (
        await registryRequest(
          `/v2/${path}/manifests/${descriptor.digest}`,
          name,
        )
      ).json()
      size +=
        (child.layers ?? []).reduce((sum, layer) => sum + layer.size, 0) +
        (child.config?.size ?? 0)
      const platform = descriptor.platform
      if (platform)
        platforms.push(
          `${platform.os}/${platform.architecture}${platform.variant ? `/${platform.variant}` : ""}`,
        )
    }
    return { ...base, size, platforms }
  }
  const size =
    (manifest.layers ?? []).reduce((sum, layer) => sum + layer.size, 0) +
    (manifest.config?.size ?? 0)
  if (!manifest.config) return { ...base, size, platforms: [] }
  const imageConfig = await (
    await registryRequest(`/v2/${path}/blobs/${manifest.config.digest}`, name)
  ).json()
  return {
    ...base,
    size,
    created: imageConfig.created ?? null,
    platforms:
      imageConfig.os && imageConfig.architecture
        ? [`${imageConfig.os}/${imageConfig.architecture}`]
        : [],
  }
}

export async function deleteManifest(name: string, digest: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest))
    throw new HttpError(400, "Invalid manifest digest.")
  await registryRequest(
    `/v2/${repositoryPath(name)}/manifests/${digest}`,
    name,
    "DELETE",
  )
  invalidateRegistryCatalogCache(name)
}
