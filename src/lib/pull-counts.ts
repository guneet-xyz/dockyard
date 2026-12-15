import { and, eq, gte, lt, lte, sql } from "drizzle-orm"

import { db, type DatabaseExecutor } from "./db"
import {
  imageTagPulls,
  projects,
  registryPullEvents,
  registryPullWindows,
  repositories,
} from "./db/schema"
import { repositoryIdentity } from "./image-names"
import {
  countablePull,
  PULL_DEDUPLICATION_WINDOW_MS,
  pullAfterReset,
  pullClientKey,
  taggedPush,
  type RegistryEvent,
} from "./registry-events"
import { withImageResource } from "./resource-locks"

// Deleted images/projects stay retired, and counter resets reject older events.
async function countable(
  tx: DatabaseExecutor,
  repositoryName: string,
  timestamp: string,
) {
  const projectName = repositoryIdentity(repositoryName).projectName
  const [image, project] = await Promise.all([
    tx
      .select({
        deletedAt: repositories.deletedAt,
        resetAt: repositories.pullCountsResetAt,
      })
      .from(repositories)
      .where(eq(repositories.name, repositoryName))
      .limit(1)
      .then((rows) => rows[0]),
    projectName
      ? tx
          .select({
            deletedAt: projects.deletedAt,
            resetAt: projects.pullCountsResetAt,
          })
          .from(projects)
          .where(eq(projects.name, projectName))
          .limit(1)
          .then((rows) => rows[0])
      : Promise.resolve(undefined),
  ])
  return (
    !image?.deletedAt &&
    !project?.deletedAt &&
    pullAfterReset(timestamp, image?.resetAt, project?.resetAt)
  )
}

export async function recordPull(event: RegistryEvent) {
  const target = countablePull(event)
  if (!target) return
  const clientKey = pullClientKey(
    event,
    target,
    process.env.REGISTRY_WEBHOOK_SECRET ?? "",
  )
  await withImageResource(
    target.repositoryName,
    async (tx) => {
      const receipt = await tx
        .insert(registryPullEvents)
        .values({ id: event.id })
        .onConflictDoNothing()
        .returning({ id: registryPullEvents.id })
      if (!receipt.length) return
      if (!(await countable(tx, target.repositoryName, event.timestamp))) return
      if (clientKey) {
        // Atomic per-client window: the conflicting row only advances (and counts)
        // once the previous counted lookup is older than the window.
        const countedAt = new Date(event.timestamp)
        const windowStart = new Date(
          countedAt.getTime() - PULL_DEDUPLICATION_WINDOW_MS,
        )
        const opened = await tx
          .insert(registryPullWindows)
          .values({ key: clientKey, countedAt })
          .onConflictDoUpdate({
            target: registryPullWindows.key,
            set: { countedAt },
            setWhere: lte(registryPullWindows.countedAt, windowStart),
          })
          .returning({ key: registryPullWindows.key })
        if (!opened.length) return
      }
      await tx
        .insert(imageTagPulls)
        .values({ ...target, pullCount: 1 })
        .onConflictDoUpdate({
          target: [imageTagPulls.repositoryName, imageTagPulls.tag],
          set: { pullCount: sql`${imageTagPulls.pullCount} + 1` },
        })
    },
    false,
  )
}

// Publishers look a tag up immediately before pushing it (for example
// `docker buildx imagetools create`). A lookup counted by the same client within
// the window before its push of that tag was part of publishing, not a pull, so it
// is withdrawn. Call once per push, inside the transaction that records its receipt.
export async function retractPublishingLookup(
  tx: DatabaseExecutor,
  event: RegistryEvent,
) {
  const target = taggedPush(event)
  if (!target) return
  const clientKey = pullClientKey(
    event,
    target,
    process.env.REGISTRY_WEBHOOK_SECRET ?? "",
  )
  if (!clientKey) return
  const pushedAt = new Date(event.timestamp)
  if (!Number.isFinite(pushedAt.getTime())) return
  // Deleting the window means later lookups by this client count normally.
  const [lookup] = await tx
    .delete(registryPullWindows)
    .where(
      and(
        eq(registryPullWindows.key, clientKey),
        gte(
          registryPullWindows.countedAt,
          new Date(pushedAt.getTime() - PULL_DEDUPLICATION_WINDOW_MS),
        ),
        lte(registryPullWindows.countedAt, pushedAt),
      ),
    )
    .returning({ countedAt: registryPullWindows.countedAt })
  if (
    !lookup ||
    !(await countable(
      tx,
      target.repositoryName,
      lookup.countedAt.toISOString(),
    ))
  )
    return
  await tx
    .update(imageTagPulls)
    .set({ pullCount: sql`greatest(${imageTagPulls.pullCount} - 1, 0)` })
    .where(
      and(
        eq(imageTagPulls.repositoryName, target.repositoryName),
        eq(imageTagPulls.tag, target.tag),
      ),
    )
}

export const PULL_WINDOW_RETENTION_MS = 10 * PULL_DEDUPLICATION_WINDOW_MS
// Retain pull event receipts well beyond Distribution's in-memory retry horizon
// while bounding registry_pull_events table growth.
export const PULL_EVENT_RETENTION_MS = 72 * 60 * 60 * 1000
export const PULL_PRUNE_INTERVAL_MS = 5 * 60 * 1000

let lastPullPruneAt = 0

// Closed windows no longer affect counting; keep a margin for delayed notifications.
// Old receipt IDs are pruned once outside the 72-hour retry retention window.
export async function pruneRecentPulls(
  connection: DatabaseExecutor = db(),
  now = new Date(),
) {
  const windowCutoff = new Date(now.getTime() - PULL_WINDOW_RETENTION_MS)
  const eventCutoff = new Date(now.getTime() - PULL_EVENT_RETENTION_MS)
  await connection
    .delete(registryPullWindows)
    .where(lt(registryPullWindows.countedAt, windowCutoff))
  await connection
    .delete(registryPullEvents)
    .where(lt(registryPullEvents.receivedAt, eventCutoff))
}

export async function pruneRecentPullsIfDue(
  connection: DatabaseExecutor = db(),
  now = new Date(),
) {
  const timestamp = now.getTime()
  if (
    lastPullPruneAt > 0 &&
    timestamp >= lastPullPruneAt &&
    timestamp - lastPullPruneAt < PULL_PRUNE_INTERVAL_MS
  )
    return false
  lastPullPruneAt = timestamp
  try {
    await pruneRecentPulls(connection, now)
    return true
  } catch (error) {
    // Allow a retry on a subsequent webhook without failing notification delivery.
    lastPullPruneAt = 0
    console.warn("Failed to prune expired pull tracking rows:", error)
    return false
  }
}

export function resetPullPruneTimer() {
  lastPullPruneAt = 0
}

export async function repositoryPullTotals(
  connection: DatabaseExecutor = db(),
) {
  const rows = await connection
    .select({
      name: imageTagPulls.repositoryName,
      count: sql<number>`sum(${imageTagPulls.pullCount})`.mapWith(Number),
    })
    .from(imageTagPulls)
    .groupBy(imageTagPulls.repositoryName)
  return new Map(rows.map((row) => [row.name, row.count]))
}

export async function imagePullCounts(
  name: string,
  connection: DatabaseExecutor = db(),
) {
  const rows = await connection
    .select({ tag: imageTagPulls.tag, count: imageTagPulls.pullCount })
    .from(imageTagPulls)
    .where(eq(imageTagPulls.repositoryName, name))
  return {
    total: rows.reduce((sum, row) => sum + row.count, 0),
    byTag: new Map(rows.map((row) => [row.tag, row.count])),
  }
}
