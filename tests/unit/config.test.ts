import { afterEach, describe, expect, it, vi } from "vitest"

import { config } from "@/lib/config"

afterEach(() => vi.unstubAllEnvs())

describe("single-endpoint configuration", () => {
  it("defaults the public registry host to the web origin", () => {
    vi.stubEnv("APP_URL", undefined)
    vi.stubEnv("REGISTRY_PUBLIC_HOST", undefined)
    expect(config.registryHost).toBe("localhost:3000")
  })

  it("derives Docker commands from a configured HTTPS origin", () => {
    vi.stubEnv("APP_URL", "https://dockyard.example.com")
    vi.stubEnv("REGISTRY_PUBLIC_HOST", undefined)
    expect(config.registryHost).toBe("dockyard.example.com")
    expect(config.secureCookies).toBe(true)
  })

  it("preserves custom ports and IPv6 hosts", () => {
    vi.stubEnv("APP_URL", "http://[::1]:3100")
    vi.stubEnv("REGISTRY_PUBLIC_HOST", undefined)
    expect(config.registryHost).toBe("[::1]:3100")
  })

  it("allows a separate registry host only when explicitly configured for development", () => {
    vi.stubEnv("APP_URL", "http://localhost:3000")
    vi.stubEnv("REGISTRY_PUBLIC_HOST", "localhost:5000")
    expect(config.registryHost).toBe("localhost:5000")
  })

  it("parses optional comma- and whitespace-separated TRUSTED_PROXIES entries", () => {
    vi.stubEnv("TRUSTED_PROXIES", undefined)
    expect(config.trustedProxies).toEqual([])

    vi.stubEnv("TRUSTED_PROXIES", "  ,  ")
    expect(config.trustedProxies).toEqual([])

    vi.stubEnv(
      "TRUSTED_PROXIES",
      "10.88.0.0/16, 172.16.0.0/12  127.0.0.1\t::1,fd00::/8",
    )
    expect(config.trustedProxies.map((entry) => entry.raw)).toEqual([
      "10.88.0.0/16",
      "172.16.0.0/12",
      "127.0.0.1",
      "::1",
      "fd00::/8",
    ])
  })

  it.each([
    "not-an-ip",
    "10.0.0.0/33",
    "10.0.0.0/-1",
    "10.0.0.0/08",
    "10.0.0.0/",
    "10.0.0.0/16/24",
    "2001:db8::/129",
    "2001:db8::/abc",
    "256.0.0.1",
    "private_ranges",
    "fe80::%eth0",
    "::%eth0",
    "fe80::1%eth0.10",
    "::ffff:192.0.2.1%eth0",
    "fe80::%eth0/64",
    "fe80::1%eth0/128",
  ])("rejects invalid TRUSTED_PROXIES entry %j", (value) => {
    vi.stubEnv("TRUSTED_PROXIES", value)
    expect(() => config.trustedProxies).toThrow(/Invalid TRUSTED_PROXIES entry/)
  })
})
