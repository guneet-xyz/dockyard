import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

const execute = promisify(execFile)
const script = fileURLToPath(
  new URL("../../deploy/ingress-entrypoint.sh", import.meta.url),
)

function render(env: Record<string, string> = {}) {
  return execute("/bin/sh", [script, "--print-config"], {
    env: {
      ...process.env,
      INGRESS_PUBLIC_URL: "http://localhost:3000",
      WEB_UPSTREAM_URL: "http://web:3000",
      REGISTRY_UPSTREAM_URL: "http://registry:5000",
      TRUSTED_PROXIES: "",
      ...env,
    },
  })
}

describe("environment-driven ingress configuration", () => {
  it("renders an HTTP listener, registry routing, and a private readiness check", async () => {
    const { stdout } = await render()
    expect(stdout).toContain("auto_https off")
    expect(stdout).toContain(":80 {")
    expect(stdout).toContain("@registry path /v2 /v2/*")
    expect(stdout).toContain("reverse_proxy http://registry:5000")
    expect(stdout).toContain("reverse_proxy http://web:3000")
    expect(stdout).toContain("bind 127.0.0.1")
    expect(stdout).toContain("rewrite * /api/health")
    expect(stdout).not.toContain("handle_path")
    expect(stdout).not.toContain("header_up")
    expect(stdout).not.toContain("request_buffers")
    expect(stdout.indexOf("(dockyard_routes)")).toBeLessThan(
      stdout.indexOf("import dockyard_routes"),
    )
  })

  it("caps request bodies on web routes above 5 MiB while leaving registry routes uncapped", async () => {
    const { stdout } = await render()
    const registryStart = stdout.indexOf("handle @registry {")
    const webStart = stdout.indexOf("  handle {", registryStart)
    const routesEnd = stdout.indexOf("\n}\n", webStart)
    expect(registryStart).toBeGreaterThan(-1)
    expect(webStart).toBeGreaterThan(registryStart)
    expect(routesEnd).toBeGreaterThan(webStart)

    const registryBlock = stdout.slice(registryStart, webStart)
    const webBlock = stdout.slice(webStart, routesEnd)

    expect(registryBlock).not.toContain("request_body")
    expect(registryBlock).not.toContain("max_size")
    expect(webBlock).toContain("request_body {")
    expect(webBlock).toContain("max_size 8MB")
  })

  it("accepts custom root HTTP/HTTPS endpoints and normalizes trailing slashes", async () => {
    const { stdout } = await render({
      WEB_UPSTREAM_URL: "https://ui.example.com:8443/",
      REGISTRY_UPSTREAM_URL: "http://registry_api:5100/",
    })
    expect(stdout).toContain("reverse_proxy https://ui.example.com:8443")
    expect(stdout).toContain("reverse_proxy http://registry_api:5100")
    expect(stdout).not.toContain("reverse_proxy https://ui.example.com:8443/")
  })

  it("does not redirect when an outer proxy owns the HTTPS public origin", async () => {
    const { stdout } = await render({
      APP_URL: "https://dockyard.example.com",
      INGRESS_PUBLIC_URL: "http://localhost:3000",
    })
    expect(stdout).toContain("auto_https off")
    expect(stdout).not.toContain("redir ")
    expect(stdout).not.toContain("https://dockyard.example.com {")
  })

  it("keeps the HTTP-only Compose gateway independent of APP_URL", async () => {
    const compose = await readFile(
      new URL("../../deploy/compose.yaml", import.meta.url),
      "utf8",
    )
    const line = compose
      .split("\n")
      .find((value) => value.trim().startsWith("INGRESS_PUBLIC_URL:"))
    expect(line).toBe(
      "      INGRESS_PUBLIC_URL: ${INGRESS_PUBLIC_URL:-http://localhost:3000}",
    )
  })

  it("enables managed HTTPS and redirects to the full public origin, including custom ports", async () => {
    const { stdout } = await render({
      INGRESS_PUBLIC_URL: "https://dockyard.example.com:8443/",
    })
    expect(stdout).toContain("auto_https disable_redirects")
    expect(stdout).toContain("https://dockyard.example.com {")
    expect(stdout).toContain("redir https://dockyard.example.com:8443{uri} 308")
    expect(stdout).not.toContain("https://dockyard.example.com:8443 {")
  })

  it("supports bracketed IPv6 URLs without confusing the address with a port", async () => {
    const { stdout } = await render({
      INGRESS_PUBLIC_URL: "https://[::1]:3443",
      WEB_UPSTREAM_URL: "http://[::1]:3000",
      REGISTRY_UPSTREAM_URL: "http://[2001:db8::1]",
    })
    expect(stdout).toContain("https://[::1] {")
    expect(stdout).toContain("redir https://[::1]:3443{uri} 308")
    expect(stdout).toContain("reverse_proxy http://[2001:db8::1]")
  })

  it.each([
    "",
    "ftp://web:3000",
    "http://user:secret@web:3000",
    "http://web:3000/api",
    "http://web:3000?query=x",
    "http://web:3000#fragment",
    "http://web:0",
    "http://web:65536",
    "http://web:-1",
    "http://web:3000\nimport /secrets",
    "http://web:3000\n",
    "http://web:3000\r",
    "http://web:3000 { respond unsafe }",
    "http://{env.SECRET}:3000",
    "http://web:3000//",
  ])("rejects an unsafe or unsupported upstream URL: %j", async (value) => {
    await expect(render({ WEB_UPSTREAM_URL: value })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("WEB_UPSTREAM_URL must be"),
    })
  })

  it("also validates the public origin and registry endpoint", async () => {
    await expect(
      render({ INGRESS_PUBLIC_URL: "https://example.com/other" }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("INGRESS_PUBLIC_URL must be"),
    })
    await expect(
      render({ REGISTRY_UPSTREAM_URL: "http://registry:99999" }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("REGISTRY_UPSTREAM_URL must be"),
    })
  })

  it("does not echo rejected upstream credentials", async () => {
    const result = await render({
      REGISTRY_UPSTREAM_URL:
        "https://user:private-password@registry.example.com",
    }).catch((error: { code: number; stdout: string; stderr: string }) => error)
    expect(result).toMatchObject({ code: 1 })
    expect(`${result.stdout}${result.stderr}`).not.toContain("private-password")
  })

  it("omits trusted_proxies by default when TRUSTED_PROXIES is unset or blank", async () => {
    const { stdout: unsetStdout } = await render({ TRUSTED_PROXIES: "" })
    expect(unsetStdout).not.toContain("trusted_proxies")
    expect(unsetStdout).not.toContain("servers {")

    const { stdout: blankStdout } = await render({ TRUSTED_PROXIES: "  ,  " })
    expect(blankStdout).not.toContain("trusted_proxies")
    expect(blankStdout).not.toContain("servers {")
  })

  it("renders Caddy global trusted_proxies static block for valid IPv4 and IPv6 addresses and CIDRs", async () => {
    const { stdout: httpStdout } = await render({
      TRUSTED_PROXIES:
        "10.88.0.0/16, 172.16.0.0/12  127.0.0.1,::1,fd00::/8,::ffff:10.88.0.2/128",
    })
    expect(httpStdout).toContain(
      "{\n  auto_https off\n  servers {\n    trusted_proxies static 10.88.0.0/16 172.16.0.0/12 127.0.0.1 ::1 fd00::/8 ::ffff:10.88.0.2/128\n  }\n}",
    )

    const { stdout: httpsStdout } = await render({
      INGRESS_PUBLIC_URL: "https://dockyard.example.com",
      TRUSTED_PROXIES: "10.88.0.2, 2001:db8::/32",
    })
    expect(httpsStdout).toContain(
      "{\n  auto_https disable_redirects\n  servers {\n    trusted_proxies static 10.88.0.2 2001:db8::/32\n  }\n}",
    )
  })

  it.each([
    "private_ranges",
    "10.0.0.0/33",
    "10.0.0.0/08",
    "10.0.0.0/-1",
    "10.0.0.0/",
    "256.0.0.1",
    "01.2.3.4",
    "10.0.0.*",
    "2001:db8::/129",
    "2001:db8:::1",
    "2001::db8::1",
    ":2001:db8::1",
    "2001:db8::1:",
    "1:2:3:4:5:6:7:8::",
    "10.88.0.0/16\nimport /secrets",
    "10.88.0.0/16\r",
    "10.88.0.0/16 { respond unsafe }",
    "{env.SECRET}",
  ])(
    "rejects an invalid or unsafe TRUSTED_PROXIES value: %j",
    async (value) => {
      await expect(render({ TRUSTED_PROXIES: value })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("TRUSTED_PROXIES must be"),
      })
    },
  )
})
