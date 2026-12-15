import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"
import { describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../", import.meta.url))
const publicPath = (file: string) => join(root, "public", file)
const readText = (path: string) => readFileSync(join(root, path), "utf8")

type WebManifest = {
  name: string
  short_name: string
  start_url: string
  display: string
  theme_color: string
  background_color: string
  icons: Array<{
    src: string
    sizes: string
    type: string
    purpose?: string
  }>
}

describe("favicon and icon kit", () => {
  it("replaces legacy src/app/icon.svg with the Sigil kit in public/", () => {
    expect(existsSync(join(root, "src/app/icon.svg"))).toBe(false)
    expect(existsSync(join(root, "src/app/favicon.ico"))).toBe(false)
    expect(existsSync(join(root, "src/app/apple-icon.png"))).toBe(false)
    expect(existsSync(join(root, "src/app/manifest.ts"))).toBe(false)

    const svg = readText("public/favicon.svg")
    expect(svg).toMatch(/^<svg\b/)
    expect(svg).toContain('viewBox="0 0 64 64"')
    expect(svg).toContain("#0e1319")
    expect(svg).toContain("#6ce9ba")
  })

  it("includes a valid multi-size favicon.ico with 16x16, 32x32, and 48x48 PNG entries", () => {
    const ico = readFileSync(publicPath("favicon.ico"))
    expect(ico.readUInt16LE(0)).toBe(0)
    expect(ico.readUInt16LE(2)).toBe(1)
    const count = ico.readUInt16LE(4)
    expect(count).toBe(3)

    const sizes: string[] = []
    for (let index = 0; index < count; index++) {
      const entryOffset = 6 + index * 16
      const width = ico[entryOffset] || 256
      const height = ico[entryOffset + 1] || 256
      const byteLength = ico.readUInt32LE(entryOffset + 8)
      const imageOffset = ico.readUInt32LE(entryOffset + 12)
      expect(byteLength).toBeGreaterThan(0)
      expect(ico.subarray(imageOffset, imageOffset + 4).toString("hex")).toBe(
        "89504e47",
      )
      sizes.push(`${width}x${height}`)
    }
    expect(sizes).toEqual(["16x16", "32x32", "48x48"])
  })

  it.each([
    ["favicon-16.png", 16, 16],
    ["favicon-32.png", 32, 32],
    ["apple-touch-icon.png", 180, 180],
    ["icon-192.png", 192, 192],
    ["icon-512.png", 512, 512],
    ["icon-512-maskable.png", 512, 512],
  ])("provides valid PNG asset %s at %dx%d", async (file, width, height) => {
    const metadata = await sharp(publicPath(file)).metadata()
    expect(metadata.format).toBe("png")
    expect(metadata.width).toBe(width)
    expect(metadata.height).toBe(height)
  })

  it("ships a valid web app manifest whose icons all exist with matching sizes", async () => {
    const manifest = JSON.parse(
      readText("public/site.webmanifest"),
    ) as WebManifest
    expect(manifest.name).toBe("Dockyard")
    expect(manifest.short_name).toBe("Dockyard")
    expect(manifest.start_url).toBe("/")
    expect(manifest.display).toBe("standalone")
    expect(manifest.theme_color).toBe("#0e1319")
    expect(manifest.background_color).toBe("#0e1319")
    expect(manifest.icons.length).toBe(3)
    expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(
      true,
    )

    for (const icon of manifest.icons) {
      expect(icon.src.startsWith("/")).toBe(true)
      const file = publicPath(icon.src.slice(1))
      expect(existsSync(file)).toBe(true)
      const metadata = await sharp(file).metadata()
      expect(`${metadata.width}x${metadata.height}`).toBe(icon.sizes)
      expect(icon.type).toBe("image/png")
    }
  })

  it("wires metadata, viewport, and standalone runtime copies for public/", () => {
    const layout = readText("src/app/layout.tsx")
    expect(layout).toContain('manifest: "/site.webmanifest"')
    expect(layout).toContain('url: "/favicon.ico"')
    expect(layout).toContain('url: "/favicon.svg"')
    expect(layout).toContain('url: "/favicon-32.png"')
    expect(layout).toContain('url: "/favicon-16.png"')
    expect(layout).toContain('url: "/apple-touch-icon.png"')
    expect(layout).toContain('themeColor: "#0e1319"')
    expect(layout).toContain('colorScheme: "dark"')

    const dockerfile = readText("Dockerfile")
    expect(dockerfile).toContain(
      "COPY --from=web-builder --chown=dockyard:dockyard /app/public ./public",
    )

    const startScript = readText("scripts/start.mjs")
    expect(startScript).toContain(
      'await cp("public", ".next/standalone/public", { recursive: true })',
    )
  })
})
