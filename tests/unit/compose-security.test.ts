import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { parse } from "yaml"

type ComposeService = {
  image?: string
  user?: string
  volumes?: string[]
  depends_on?: Record<string, { condition?: string }>
}

type ComposeFile = {
  services: Record<string, ComposeService>
  volumes?: Record<string, unknown>
}

type RegistryConfig = {
  auth?: {
    token?: {
      rootcertbundle?: string
    }
  }
}

const execute = promisify(execFile)
const root = fileURLToPath(new URL("../../", import.meta.url))
const temporaryRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir()
const initScript = join(root, "deploy", "init-certs.sh")
const folders: string[] = []

afterEach(async () => {
  await Promise.all(
    folders
      .splice(0)
      .map((folder) => rm(folder, { recursive: true, force: true })),
  )
})

async function createTempDir(prefix: string) {
  const folder = await mkdtemp(join(temporaryRoot, `dockyard-${prefix}-`))
  folders.push(folder)
  return folder
}

async function runInitCerts({
  certsDir,
  publicCertsDir,
  registryDataDir,
  ownerByPath = {},
  defaultOwner = "0:0",
}: {
  certsDir: string
  publicCertsDir: string
  registryDataDir: string
  ownerByPath?: Record<string, string>
  defaultOwner?: string
}) {
  const binDir = await createTempDir("init-bin")
  const chownLog = join(binDir, "chown.log")
  await writeFile(chownLog, "")
  await writeFile(
    join(binDir, "chown"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$CHOWN_LOG"
`,
    { mode: 0o700 },
  )

  const ownerRules = Object.entries(ownerByPath)
    .map(([path, owner]) => `  "${path}") printf '%s\\n' "${owner}"; exit 0 ;;`)
    .join("\n")
  await writeFile(
    join(binDir, "stat"),
    `#!/bin/sh
if [ "$1" = "-c" ] && [ "$2" = "%u:%g" ]; then
  case "$3" in
${ownerRules}
    *) printf '%s\\n' "${defaultOwner}"; exit 0 ;;
  esac
fi
exec /usr/bin/stat "$@"
`,
    { mode: 0o700 },
  )

  const result = await execute("/bin/sh", [initScript], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      CHOWN_LOG: chownLog,
      DOCKYARD_CERTS_DIR: certsDir,
      DOCKYARD_PUBLIC_CERTS_DIR: publicCertsDir,
      DOCKYARD_REGISTRY_DATA_DIR: registryDataDir,
    },
  })

  const chownCalls = (await readFile(chownLog, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)

  return { ...result, chownCalls }
}

describe("Compose JWT key isolation and non-root registry", () => {
  const compose = parse(
    readFileSync(join(root, "deploy/compose.yaml"), "utf8"),
  ) as ComposeFile
  const registryConfig = parse(
    readFileSync(join(root, "deploy/registry.yml"), "utf8"),
  ) as RegistryConfig

  it("isolates private signing keys from the non-root registry container", () => {
    expect(compose.services.registry.image).toBe("registry:3.1.2")
    expect(compose.services.registry.user).toBe("1001:1001")
    expect(compose.services.registry.depends_on?.init?.condition).toBe(
      "service_completed_successfully",
    )

    const registryVolumes = compose.services.registry.volumes ?? []
    expect(registryVolumes).toContain("registry_public_certs:/certs:ro")
    expect(registryVolumes).toContain("registry_data:/var/lib/registry")
    expect(
      registryVolumes.some((entry) => entry.startsWith("registry_certs:")),
    ).toBe(false)

    const webVolumes = compose.services.web.volumes ?? []
    expect(webVolumes).toContain("registry_certs:/certs:ro")
    expect(
      webVolumes.some((entry) => entry.startsWith("registry_public_certs:")),
    ).toBe(false)

    const initVolumes = compose.services.init.volumes ?? []
    expect(initVolumes).toContain("registry_certs:/certs")
    expect(initVolumes).toContain("registry_public_certs:/public-certs")
    expect(initVolumes).toContain("registry_data:/var/lib/registry")

    expect(compose.volumes).toHaveProperty("registry_certs")
    expect(compose.volumes).toHaveProperty("registry_public_certs")
    expect(registryConfig.auth?.token?.rootcertbundle).toBe("/certs/token.crt")
  })

  it("checks non-root registry identity and missing private key in CI service verification", () => {
    const verify = readFileSync(
      join(root, "scripts/ci/verify-services.sh"),
      "utf8",
    )
    expect(verify).toContain('test "$(id -u)" = 1001')
    expect(verify).toContain("test ! -e /certs/token.key")
    expect(verify).toContain("test -s /certs/token.crt")
  })
})

describe("init-certs.sh public certificate sync and volume ownership", () => {
  it("generates signing material and syncs only token.crt to the public volume", async () => {
    const workspace = await createTempDir("init-fresh")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(registryDataDir)

    const { stdout, chownCalls } = await runInitCerts({
      certsDir,
      publicCertsDir,
      registryDataDir,
      defaultOwner: "0:0",
    })

    expect(stdout).toContain("Registry signing certificate ready.")
    const privateKey = await readFile(join(certsDir, "token.key"), "utf8")
    const privateCert = await readFile(join(certsDir, "token.crt"), "utf8")
    const publicCert = await readFile(join(publicCertsDir, "token.crt"), "utf8")

    expect(privateKey).toContain("BEGIN PRIVATE KEY")
    expect(privateCert).toContain("BEGIN CERTIFICATE")
    expect(publicCert).toBe(privateCert)
    await expect(access(join(publicCertsDir, "token.key"))).rejects.toThrow()

    expect((await stat(certsDir)).mode & 0o777).toBe(0o750)
    expect((await stat(join(certsDir, "token.key"))).mode & 0o777).toBe(0o600)
    expect((await stat(join(certsDir, "token.crt"))).mode & 0o777).toBe(0o644)
    expect((await stat(publicCertsDir)).mode & 0o777).toBe(0o755)
    expect((await stat(join(publicCertsDir, "token.crt"))).mode & 0o777).toBe(
      0o644,
    )

    expect(chownCalls).toContain(`-R 1001:1001 ${certsDir}`)
    expect(chownCalls).toContain(`1001:1001 ${publicCertsDir}`)
    expect(chownCalls).toContain(`-R 1001:1001 ${registryDataDir}`)
  })

  it("preserves existing signing keys on upgrade and removes any stray token.key from public certs", async () => {
    const workspace = await createTempDir("init-upgrade")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(publicCertsDir)
    await mkdir(join(registryDataDir, "docker"), { recursive: true })

    const existingKey = "EXISTING-PRIVATE-KEY\n"
    const existingCert = "EXISTING-PUBLIC-CERT\n"
    await writeFile(join(certsDir, "token.key"), existingKey, { mode: 0o600 })
    await writeFile(join(certsDir, "token.crt"), existingCert, { mode: 0o644 })
    await writeFile(join(publicCertsDir, "token.key"), "STRAY-PRIVATE-KEY\n")

    const { chownCalls } = await runInitCerts({
      certsDir,
      publicCertsDir,
      registryDataDir,
      ownerByPath: {
        [registryDataDir]: "1001:1001",
        [join(registryDataDir, "docker")]: "0:0",
      },
    })

    expect(await readFile(join(certsDir, "token.key"), "utf8")).toBe(
      existingKey,
    )
    expect(await readFile(join(certsDir, "token.crt"), "utf8")).toBe(
      existingCert,
    )
    expect(await readFile(join(publicCertsDir, "token.crt"), "utf8")).toBe(
      existingCert,
    )
    await expect(access(join(publicCertsDir, "token.key"))).rejects.toThrow()
    expect(chownCalls).toContain(`-R 1001:1001 ${registryDataDir}`)
  })

  it("skips recursive registry data chown when storage is already owned by 1001:1001", async () => {
    const workspace = await createTempDir("init-idempotent")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(publicCertsDir)
    await mkdir(join(registryDataDir, "docker/registry/v2/blobs"), {
      recursive: true,
    })
    await mkdir(join(registryDataDir, "docker/registry/v2/repositories"), {
      recursive: true,
    })
    await writeFile(join(certsDir, "token.key"), "EXISTING-KEY\n")
    await writeFile(join(certsDir, "token.crt"), "EXISTING-CERT\n")

    const { chownCalls } = await runInitCerts({
      certsDir,
      publicCertsDir,
      registryDataDir,
      defaultOwner: "1001:1001",
    })

    expect(chownCalls).not.toContain(`-R 1001:1001 ${registryDataDir}`)
  })

  it("refuses to run if private and public cert directories point to the same directory", async () => {
    const workspace = await createTempDir("init-same-dir")
    const certsDir = join(workspace, "certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(registryDataDir)
    await writeFile(join(certsDir, "token.key"), "EXISTING-KEY\n")
    await writeFile(join(certsDir, "token.crt"), "EXISTING-CERT\n")

    await expect(
      runInitCerts({
        certsDir,
        publicCertsDir: certsDir,
        registryDataDir,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("must be distinct"),
    })
    expect(await readFile(join(certsDir, "token.key"), "utf8")).toBe(
      "EXISTING-KEY\n",
    )
  })

  it("refuses to run when PUBLIC_CERTS_DIR is a symlink pointing to CERTS_DIR without deleting token.key", async () => {
    const workspace = await createTempDir("init-symlink-dir")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(registryDataDir)
    await symlink(certsDir, publicCertsDir)
    await writeFile(join(certsDir, "token.key"), "EXISTING-KEY\n")
    await writeFile(join(certsDir, "token.crt"), "EXISTING-CERT\n")

    await expect(
      runInitCerts({
        certsDir,
        publicCertsDir,
        registryDataDir,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("must be distinct"),
    })
    expect(await readFile(join(certsDir, "token.key"), "utf8")).toBe(
      "EXISTING-KEY\n",
    )
    expect(await readFile(join(certsDir, "token.crt"), "utf8")).toBe(
      "EXISTING-CERT\n",
    )
  })

  it("fails loudly when only token.key exists without overwriting it or creating token.crt", async () => {
    const workspace = await createTempDir("init-key-only")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(publicCertsDir)
    await mkdir(registryDataDir)
    await writeFile(join(certsDir, "token.key"), "EXISTING-KEY\n")

    await expect(
      runInitCerts({
        certsDir,
        publicCertsDir,
        registryDataDir,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Partial signing keypair"),
    })
    expect(await readFile(join(certsDir, "token.key"), "utf8")).toBe(
      "EXISTING-KEY\n",
    )
    await expect(access(join(certsDir, "token.crt"))).rejects.toThrow()
    await expect(access(join(publicCertsDir, "token.crt"))).rejects.toThrow()
  })

  it("fails loudly when only token.crt exists without generating a private key inside the directory", async () => {
    const workspace = await createTempDir("init-crt-only")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(publicCertsDir)
    await mkdir(registryDataDir)
    await writeFile(join(certsDir, "token.crt"), "EXISTING-CERT\n")

    await expect(
      runInitCerts({
        certsDir,
        publicCertsDir,
        registryDataDir,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Partial signing keypair"),
    })
    expect(await readFile(join(certsDir, "token.crt"), "utf8")).toBe(
      "EXISTING-CERT\n",
    )
    await expect(access(join(certsDir, "token.key"))).rejects.toThrow()
    await expect(access(join(publicCertsDir, "token.crt"))).rejects.toThrow()
  })

  it.each([
    { label: "empty token.key", keyContent: "", crtContent: "EXISTING-CERT\n" },
    { label: "empty token.crt", keyContent: "EXISTING-KEY\n", crtContent: "" },
  ])(
    "fails loudly on $label without overwriting existing files",
    async ({ keyContent, crtContent }) => {
      const workspace = await createTempDir("init-empty-file")
      const certsDir = join(workspace, "certs")
      const publicCertsDir = join(workspace, "public-certs")
      const registryDataDir = join(workspace, "registry-data")
      await mkdir(certsDir)
      await mkdir(publicCertsDir)
      await mkdir(registryDataDir)
      await writeFile(join(certsDir, "token.key"), keyContent)
      await writeFile(join(certsDir, "token.crt"), crtContent)

      await expect(
        runInitCerts({
          certsDir,
          publicCertsDir,
          registryDataDir,
        }),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Invalid or empty signing keypair"),
      })
      expect(await readFile(join(certsDir, "token.key"), "utf8")).toBe(
        keyContent,
      )
      expect(await readFile(join(certsDir, "token.crt"), "utf8")).toBe(
        crtContent,
      )
      await expect(access(join(publicCertsDir, "token.crt"))).rejects.toThrow()
    },
  )

  it("fails loudly on a broken symlink keypair file without modifying existing files", async () => {
    const workspace = await createTempDir("init-broken-symlink")
    const certsDir = join(workspace, "certs")
    const publicCertsDir = join(workspace, "public-certs")
    const registryDataDir = join(workspace, "registry-data")
    await mkdir(certsDir)
    await mkdir(publicCertsDir)
    await mkdir(registryDataDir)
    await symlink(join(workspace, "missing.key"), join(certsDir, "token.key"))
    await writeFile(join(certsDir, "token.crt"), "EXISTING-CERT\n")

    await expect(
      runInitCerts({
        certsDir,
        publicCertsDir,
        registryDataDir,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Invalid or empty signing keypair"),
    })
    expect(await readFile(join(certsDir, "token.crt"), "utf8")).toBe(
      "EXISTING-CERT\n",
    )
    await expect(access(join(publicCertsDir, "token.crt"))).rejects.toThrow()
  })
})
