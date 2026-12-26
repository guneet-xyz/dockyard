import { describe, expect, it } from "vitest"

import {
  canExtend,
  expiryFor,
  formatExpiry,
  isLaterExpiry,
  KEY_DURATIONS,
} from "@/lib/key-expiry"
import type { AccessKeyInfo } from "@/lib/types"

const now = new Date("2026-12-26T12:00:00.000Z").getTime()
const key: AccessKeyInfo = {
  id: "id",
  username: "_key_id",
  name: "key",
  ownerId: "owner-id",
  ownerUsername: "owner",
  ownerEnabled: true,
  status: "Active",
  grants: [],
  createdAt: new Date(now).toISOString(),
  expiresAt: new Date(now + 1000).toISOString(),
  revokedAt: null,
  lastUsedAt: null,
  rotatedAt: null,
}

describe("key expiry choices", () => {
  it("counts every choice from now", () => {
    expect(KEY_DURATIONS.map(({ value }) => expiryFor(value, now))).toEqual([
      "2027-01-25T12:00:00.000Z",
      "2027-03-26T12:00:00.000Z",
      "2027-12-26T12:00:00.000Z",
      null,
    ])
  })

  it("offers only choices later than the current expiry", () => {
    const available = (current: string | null) =>
      KEY_DURATIONS.filter(({ value }) =>
        isLaterExpiry(expiryFor(value, now), current),
      ).map(({ value }) => value)
    expect(available("2026-12-20T00:00:00.000Z")).toHaveLength(4)
    expect(available("2027-03-26T12:00:00.000Z")).toEqual(["365", "never"])
    expect(available("2027-12-26T12:00:00.000Z")).toEqual(["never"])
    expect(available(null)).toEqual([])
  })

  it("offers extension for active and expired keys only", () => {
    expect(canExtend(key)).toBe(true)
    expect(canExtend({ ...key, status: "Expired" })).toBe(true)
    expect(canExtend({ ...key, expiresAt: null })).toBe(false)
    expect(canExtend({ ...key, revokedAt: key.createdAt })).toBe(false)
    expect(canExtend({ ...key, ownerEnabled: false })).toBe(false)
  })

  it("shows a full date, or Never", () => {
    expect(formatExpiry(null)).toBe("Never")
    expect(formatExpiry("2027-06-15T12:00:00.000Z")).toContain("2027")
  })
})
