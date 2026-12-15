// A hard process crash during Distribution HTTP deletion cannot permanently
// wedge a resource; after the lease expires, a retry may reclaim deletion.
export const DELETION_LEASE_MS = 10 * 60 * 1000

export function isDeletionActive(
  deletingAt: Date | null | undefined,
  now = new Date(),
) {
  if (!deletingAt) return false
  return now.getTime() - deletingAt.getTime() < DELETION_LEASE_MS
}
