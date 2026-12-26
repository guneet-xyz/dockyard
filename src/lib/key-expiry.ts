import type { AccessKeyInfo } from "./types"

export const KEY_DURATIONS = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days (recommended)" },
  { value: "365", label: "1 year" },
  { value: "never", label: "No expiration" },
] as const
export type KeyDuration = (typeof KEY_DURATIONS)[number]["value"]

export function expiryFor(duration: KeyDuration, now = Date.now()) {
  return duration === "never"
    ? null
    : new Date(now + Number(duration) * 24 * 60 * 60 * 1000).toISOString()
}

// null means the key never expires, so nothing is later than it.
export function isLaterExpiry(next: string | null, current: string | null) {
  if (current === null) return false
  return next === null || new Date(next).getTime() > new Date(current).getTime()
}

export function canExtend(key: AccessKeyInfo) {
  return !key.revokedAt && key.expiresAt !== null && key.ownerEnabled
}

export function formatExpiry(value: string | null) {
  return value
    ? new Date(value).toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      })
    : "Never"
}
