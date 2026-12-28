import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { expect, test, type Page } from "@playwright/test"
import sharp from "sharp"

test("guest can browse without login and has no write controls", async ({
  page,
}) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto("/")
  await expect(
    page.getByRole("heading", { name: "Popular on Dockyard", exact: true }),
  ).toBeVisible()
  const iconLinks = await page
    .locator('head link[rel="icon"]')
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("href")),
    )
  expect(iconLinks).toEqual([
    "/favicon.ico",
    "/favicon.svg",
    "/favicon-32.png",
    "/favicon-16.png",
  ])
  await expect(page.locator('head link[rel="apple-touch-icon"]')).toHaveCount(1)
  await expect(
    page.locator('head link[rel="apple-touch-icon"]'),
  ).toHaveAttribute("href", "/apple-touch-icon.png")
  await expect(page.locator('head link[rel="manifest"]')).toHaveCount(1)
  await expect(page.locator('head link[rel="manifest"]')).toHaveAttribute(
    "href",
    "/site.webmanifest",
  )
  await expect(page.locator('head meta[name="theme-color"]')).toHaveAttribute(
    "content",
    "#0e1319",
  )
  for (const href of [
    ...iconLinks,
    "/apple-touch-icon.png",
    "/site.webmanifest",
    "/icon-192.png",
    "/icon-512.png",
    "/icon-512-maskable.png",
  ]) {
    expect((await page.request.get(href!)).status()).toBe(200)
  }
  const logo = page
    .getByRole("complementary")
    .getByRole("link", { name: "dockyard. Container registry", exact: true })
    .locator("img")
  await expect(logo).toHaveAttribute("src", "/favicon.svg")
  await expect(logo).not.toHaveJSProperty("naturalWidth", 0)
  await expect(page.getByText("Guest access", { exact: true })).toBeVisible()
  await expect(
    page.getByRole("navigation", { name: "Administration", exact: true }),
  ).toHaveCount(0)
  await expect(page.getByText("Administration", { exact: true })).toHaveCount(0)
  await expect(
    page.getByRole("link", { name: "Access control", exact: true }),
  ).toHaveCount(0)
  await expect(
    page.getByRole("link", { name: "Activity log", exact: true }),
  ).toHaveCount(0)
  await expect(
    page.getByRole("heading", { name: "Popular projects", exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("heading", { name: "Popular images", exact: true }),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "New project" })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "New image" })).toHaveCount(0)
  await page.getByRole("link", { name: "Browse projects" }).click()
  await expect(
    page.getByRole("heading", { name: "Projects", exact: true }),
  ).toBeVisible()
  await page.getByRole("link", { name: "Images", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Images", exact: true }),
  ).toBeVisible()
  await page
    .getByRole("textbox", { name: "Search images" })
    .fill("no-such-repository-123456789")
  await expect(page.getByText("No matching images")).toBeVisible()
  await page.getByRole("button", { name: "Clear search" }).click()
  await page.getByRole("button", { name: "Grid view" }).click()
  await expect(page.getByRole("button", { name: "Grid view" })).toHaveAttribute(
    "aria-pressed",
    "true",
  )
  expect(errors).toEqual([])
})

test("mobile navigation closes on selection and layout does not overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/")
  await page.getByRole("button", { name: "Open navigation" }).click()
  await expect(
    page
      .getByRole("dialog")
      .getByRole("navigation", { name: "Administration", exact: true }),
  ).toHaveCount(0)
  await page
    .getByRole("dialog")
    .getByRole("link", { name: "Projects", exact: true })
    .click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(
    page.getByRole("heading", { name: "Projects", exact: true }),
  ).toBeVisible()
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
  await page.goto("/login")
  await expect(
    page.getByRole("heading", { name: "Sign in to Dockyard" }),
  ).toBeVisible()
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
})

test("login form rejects invalid credentials", async ({ page }) => {
  await page.goto("/login")
  await page.getByLabel("Username", { exact: true }).fill("unknown-e2e-user")
  await page.getByLabel("Password", { exact: true }).fill("not-a-real-password")
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "Incorrect username or password" }),
  ).toBeVisible()
})

for (const role of ["viewer", "maintainer"] as const) {
  test(`${role} has no administration links on desktop or mobile and direct access stays blocked`, async ({
    page,
    request,
  }) => {
    test.skip(
      !process.env.TEST_ADMIN_PASSWORD,
      "Set TEST_ADMIN_PASSWORD for role-based navigation checks",
    )
    const base = process.env.TEST_APP_URL ?? "http://localhost:3000"
    const headers = { Origin: new URL(base).origin }
    const adminLogin = await request.post(`${base}/api/auth/login`, {
      headers,
      data: {
        username: process.env.TEST_ADMIN_USERNAME ?? "admin",
        password: process.env.TEST_ADMIN_PASSWORD!,
      },
    })
    expect(adminLogin.status()).toBe(200)
    const username = `nav-${role}-${Date.now().toString(36)}`
    const password = `navigation-test-${Date.now().toString(36)}`
    expect(
      (
        await request.post(`${base}/api/users`, {
          headers,
          data: { username, password, name: `Navigation ${role}`, role },
        })
      ).status(),
    ).toBe(201)
    expect(
      (
        await page.request.post(`${base}/api/auth/login`, {
          headers,
          data: { username, password },
        })
      ).status(),
    ).toBe(200)
    expect(
      (await (await page.request.get(`${base}/api/auth/me`)).json()).user.role,
    ).toBe(role)
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto("/")
    await expect(
      page.getByRole("heading", { name: "Popular on Dockyard", exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("navigation", { name: "Administration", exact: true }),
    ).toHaveCount(0)
    await expect(page.getByText("Administration", { exact: true })).toHaveCount(
      0,
    )
    await expect(
      page.getByRole("link", { name: "Access control", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("link", { name: "Activity log", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("link", { name: "Automation keys", exact: true }),
    ).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await page
      .getByRole("button", { name: "Open navigation", exact: true })
      .click()
    const menu = page.getByRole("dialog", { name: "Navigation", exact: true })
    await expect(
      menu.getByRole("navigation", { name: "Administration", exact: true }),
    ).toHaveCount(0)
    await expect(
      menu.getByRole("link", { name: "Access control", exact: true }),
    ).toHaveCount(0)
    await expect(
      menu.getByRole("link", { name: "Activity log", exact: true }),
    ).toHaveCount(0)
    await menu.getByRole("link", { name: "Projects", exact: true }).click()
    await expect(menu).toHaveCount(0)
    for (const path of ["/users", "/activity"]) {
      await page.goto(path)
      await expect(
        page.getByRole("heading", {
          name: "Administrator access required",
          exact: true,
        }),
      ).toBeVisible()
      expect((await page.request.get(`${base}/api${path}`)).status()).toBe(403)
    }
  })
}

test("admin signs in, creates a private repository, and sees administration", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable admin browser checks",
  )
  await page.goto("/login")
  await page
    .getByLabel("Username", { exact: true })
    .fill(process.env.TEST_ADMIN_USERNAME ?? "admin")
  await page
    .getByLabel("Password", { exact: true })
    .fill(process.env.TEST_ADMIN_PASSWORD!)
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Popular on Dockyard", exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("navigation", { name: "Administration", exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("link", { name: "Access control", exact: true }),
  ).toHaveAttribute("href", "/users")
  await expect(
    page.getByRole("link", { name: "Activity log", exact: true }),
  ).toHaveAttribute("href", "/activity")
  await page.setViewportSize({ width: 390, height: 844 })
  await page
    .getByRole("button", { name: "Open navigation", exact: true })
    .click()
  const adminMenu = page.getByRole("dialog", {
    name: "Navigation",
    exact: true,
  })
  await expect(
    adminMenu.getByRole("link", { name: "Access control", exact: true }),
  ).toBeVisible()
  await expect(
    adminMenu.getByRole("link", { name: "Activity log", exact: true }),
  ).toBeVisible()
  await adminMenu.getByRole("link", { name: "Projects", exact: true }).click()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByRole("button", { name: "New project" }).click()
  const project = `browser-${Date.now().toString(36)}`
  const name = `${project}/private-app`
  await page.getByLabel("Project name", { exact: true }).fill(project)
  await page.getByLabel("Visibility", { exact: true }).click()
  await page
    .getByRole("option", { name: "Private — all images require sign-in" })
    .click()
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click()
  await expect(
    page.getByRole("heading", { name: project, exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "New image" }).click()
  await page.getByLabel("Image name", { exact: true }).fill("private-app")
  await page.getByRole("button", { name: "Create image", exact: true }).click()
  await expect(page).toHaveURL(
    new RegExp(`/projects/${project}/images/private-app$`),
  )
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible()
  await expect(page.getByText("Ready for your first image")).toBeVisible()
  await page.getByRole("tab", { name: "Settings" }).click()
  await page
    .getByLabel("Description", { exact: true })
    .fill("Created by browser verification")
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByText("Repository settings saved.")).toBeVisible()
  await page.getByRole("link", { name: "Access control", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Access control", exact: true }),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "Add user" })).toBeVisible()
  await page.getByRole("link", { name: "Activity log", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Activity log", exact: true }),
  ).toBeVisible()
  await expect(page.getByText(name).first()).toBeVisible()
})

test("automation key can be rotated, downloaded once, and revoked", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable key browser checks",
  )
  await page.goto("/login")
  await page
    .getByLabel("Username", { exact: true })
    .fill(process.env.TEST_ADMIN_USERNAME ?? "admin")
  await page
    .getByLabel("Password", { exact: true })
    .fill(process.env.TEST_ADMIN_PASSWORD!)
  await page.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Popular on Dockyard", exact: true }),
  ).toBeVisible()
  await page.getByRole("link", { name: "Your projects" }).click()
  await page.getByRole("button", { name: "New project" }).click()
  const suffix = Date.now().toString(36)
  const project = `key-browser-${suffix}`
  const keyName = `browser-build-${suffix}`
  await page.getByLabel("Project name", { exact: true }).fill(project)
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click()
  await expect(
    page.getByRole("heading", { name: project, exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "New image", exact: true }).click()
  await page.getByLabel("Image name", { exact: true }).fill("init")
  await page.getByRole("button", { name: "Create image", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: `${project}/init`, exact: true }),
  ).toBeVisible()
  await page.getByRole("link", { name: "Automation keys", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Automation keys", exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Create key", exact: true }).click()
  await page.getByLabel("Key name", { exact: true }).fill(keyName)
  await expect(
    page.getByRole("textbox", { name: "Grant 1 target", exact: true }),
  ).toHaveCount(0)
  await page
    .getByRole("combobox", { name: "Grant 1 target", exact: true })
    .click()
  await page
    .getByRole("option", { name: `${project}/init`, exact: true })
    .click()
  await page
    .getByRole("combobox", { name: "Grant 1 type", exact: true })
    .click()
  await page.getByRole("option", { name: "Project", exact: true }).click()
  await expect(
    page.getByRole("combobox", { name: "Grant 1 target", exact: true }),
  ).toContainText("Select project")
  await page
    .getByRole("combobox", { name: "Grant 1 target", exact: true })
    .click()
  await page.getByRole("option", { name: project, exact: true }).click()
  await page.getByRole("button", { name: "Add grant", exact: true }).click()
  await page
    .getByRole("combobox", { name: "Grant 2 target", exact: true })
    .click()
  await page
    .getByRole("option", { name: `${project}/init`, exact: true })
    .click()
  await page.getByRole("checkbox", { name: "Push", exact: true }).last().check()
  await page
    .getByRole("button", { name: "Create key", exact: true })
    .last()
    .click()
  await expect(
    page.getByRole("heading", { name: "Save your key secret" }),
  ).toBeVisible()
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveAttribute(
    "type",
    "password",
  )
  await expect(page.getByLabel("Docker username", { exact: true })).toHaveValue(
    /^_key_/,
  )
  const keyUsername = await page
    .getByLabel("Docker username", { exact: true })
    .inputValue()
  const keySecret = await page
    .getByLabel("Key secret", { exact: true })
    .inputValue()
  const downloading = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download JSON", exact: true }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toMatch(
    /^dockyard-key-[0-9a-f-]+\.json$/,
  )
  const file = test.info().outputPath("downloaded-key.json")
  await download.saveAs(file)
  const exported = JSON.parse(await readFile(file, "utf8"))
  expect(exported.version).toBe(1)
  expect(exported.name).toBe(keyName)
  expect(exported.username).toBe(keyUsername)
  // Assert equality without including a credential in assertion failure output.
  expect(exported.secret === keySecret).toBe(true)
  expect(exported.grants).toEqual([
    { type: "project", target: project, actions: ["pull"] },
    { type: "image", target: `${project}/init`, actions: ["pull", "push"] },
  ])
  expect(exported.expiresAt).toBeTruthy()
  expect(exported).not.toHaveProperty("secretHash")
  const secretDialog = page.getByRole("dialog", {
    name: "Save your key secret",
  })
  await page
    .getByRole("button", { name: "Show key secret", exact: true })
    .click()
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await expect
      .poll(() =>
        secretDialog.evaluate((element) => {
          const dialog = element as HTMLElement
          const bounds = dialog.getBoundingClientRect()
          const style = getComputedStyle(dialog)
          const left = bounds.left + parseFloat(style.paddingLeft)
          const right = bounds.right - parseFloat(style.paddingRight)
          return (
            bounds.left >= 0 &&
            bounds.right <= window.innerWidth + 1 &&
            dialog.scrollWidth <= dialog.clientWidth + 1 &&
            [...dialog.querySelectorAll("input, [data-slot='button']")].every(
              (control) => {
                const rectangle = control.getBoundingClientRect()
                return (
                  rectangle.left >= left - 1 && rectangle.right <= right + 1
                )
              },
            )
          )
        }),
      )
      .toBe(true)
  }
  await page
    .getByRole("button", { name: "Hide key secret", exact: true })
    .click()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page
    .getByRole("button", { name: "I saved the secret", exact: true })
    .click()
  await page.reload()
  const row = page.locator(`tr[data-key-id="${exported.id}"]`)
  await expect(row).toContainText(keyName)
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Download JSON", exact: true }),
  ).toHaveCount(0)
  // Search narrows the table to this key by a grant target.
  await page.getByLabel("Search keys", { exact: true }).fill(`${project}/init`)
  await expect(page.locator("tbody tr")).toHaveCount(1)
  await expect(row).toContainText(`${project}/init`)
  await page.getByLabel("Search keys", { exact: true }).fill(keyUsername)
  await expect(page.locator("tbody tr")).toHaveCount(1)
  await page
    .getByLabel("Search keys", { exact: true })
    .fill(`missing-${suffix}`)
  await expect(
    page.getByText("No matching keys.", { exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Clear search", exact: true }).click()
  const keyAction = async (name: string) => {
    await row
      .getByRole("button", { name: `Actions for ${keyName}`, exact: true })
      .click()
    await page.getByRole("menuitem", { name, exact: true }).click()
  }
  await keyAction("Rotate")
  await expect(
    page.getByRole("dialog", { name: "Rotate this key?" }),
  ).toContainText("old secret stops authenticating immediately")
  await page.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await keyAction("Rotate")
  // A failed rotation must not show credentials or silently dismiss the confirmation.
  await page.route(`**/api/keys/${exported.id}/rotate`, (route) =>
    route.fulfill({
      status: 409,
      json: { error: "Rotation temporarily blocked for test" },
    }),
  )
  await page.getByRole("button", { name: "Rotate key", exact: true }).click()
  await expect(
    page.getByText("Rotation temporarily blocked for test", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("dialog", { name: "Rotate this key?" }),
  ).toBeVisible()
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveCount(0)
  await page.unroute(`**/api/keys/${exported.id}/rotate`)
  await page.getByRole("button", { name: "Rotate key", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "Save your key secret" }),
  ).toBeVisible()
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveAttribute(
    "type",
    "password",
  )
  await expect(page.getByLabel("Docker username", { exact: true })).toHaveValue(
    keyUsername,
  )
  const replacementSecret = await page
    .getByLabel("Key secret", { exact: true })
    .inputValue()
  expect(replacementSecret !== keySecret).toBe(true)
  const rotationDownloadPromise = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download JSON", exact: true }).click()
  const rotationDownload = await rotationDownloadPromise
  const rotationFile = test.info().outputPath("rotated-key.json")
  await rotationDownload.saveAs(rotationFile)
  const replacement = JSON.parse(await readFile(rotationFile, "utf8"))
  expect(replacement.secret === replacementSecret).toBe(true)
  const { secret: omittedOriginal, ...originalMetadata } = exported
  const { secret: omittedReplacement, ...replacementMetadata } = replacement
  expect(Boolean(omittedOriginal && omittedReplacement)).toBe(true)
  expect(replacementMetadata).toEqual(originalMetadata)
  await page.setViewportSize({ width: 320, height: 844 })
  await expect(secretDialog).toBeVisible()
  expect(
    await secretDialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true)
  await page
    .getByRole("button", { name: "I saved the secret", exact: true })
    .click()
  // Shown with "Last used", so it stays visible at every table width.
  await expect(row.getByText(/^Rotated /)).toBeVisible()
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.reload()
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Download JSON", exact: true }),
  ).toHaveCount(0)
  await keyAction("Revoke")
  await page.getByRole("button", { name: "Revoke key", exact: true }).click()
  await expect(row.getByText("Revoked", { exact: true })).toBeVisible()
  await expect(
    row.getByRole("button", { name: `Actions for ${keyName}`, exact: true }),
  ).toHaveCount(0)
  await page.getByLabel("Filter by status", { exact: true }).click()
  await page.getByRole("option", { name: "Revoked", exact: true }).click()
  await expect(row).toBeVisible()
  await expect(page.getByText(/^\d+ keys? of \d+$/)).toBeVisible()
  await expect(
    page.locator("tbody").getByText("Active", { exact: true }),
  ).toHaveCount(0)
  await page.goto("/activity")
  await expect(
    page.getByText("Rotated automation key", { exact: true }).first(),
  ).toBeVisible()
})

const day = 24 * 60 * 60 * 1000

async function setUpKeys(page: Page) {
  const base = process.env.TEST_APP_URL ?? "http://localhost:3000"
  const headers = { Origin: new URL(base).origin }
  const login = await page.request.post(`${base}/api/auth/login`, {
    headers,
    data: {
      username: process.env.TEST_ADMIN_USERNAME ?? "admin",
      password: process.env.TEST_ADMIN_PASSWORD!,
    },
  })
  expect(login.status()).toBe(200)
  const suffix = Date.now().toString(36)
  const project = `extend-browser-${suffix}`
  expect(
    (
      await page.request.post(`${base}/api/projects`, {
        headers,
        data: { name: project, visibility: "public" },
      })
    ).status(),
  ).toBe(201)
  const createKey = async (name: string, lifetime: number | null) => {
    const response = await page.request.post(`${base}/api/keys`, {
      headers,
      data: {
        name,
        grants: [{ type: "project", target: project, actions: ["pull"] }],
        expiresAt:
          lifetime === null
            ? null
            : new Date(Date.now() + lifetime).toISOString(),
      },
    })
    expect(response.status()).toBe(201)
    return response.json()
  }
  const authenticates = async (username: string, secret: string) =>
    (
      await page.request.get(
        `${base}/api/registry/token?service=dockyard-registry`,
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}`,
          },
        },
      )
    ).status()
  const metadata = async (id: string) => {
    const { keys } = await (await page.request.get(`${base}/api/keys`)).json()
    return keys.find((key: { id: string }) => key.id === id)
  }
  return { suffix, createKey, authenticates, metadata }
}

test("automation key expiry can be extended with or without a new secret", async ({
  page,
}) => {
  // Covers three complete dialog flows, which can pass 30 seconds on a busy machine.
  test.slow()
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable key browser checks",
  )
  const { suffix, createKey, authenticates, metadata } = await setUpKeys(page)
  const permanent = await createKey(`extend-permanent-${suffix}`, null)
  const expired = await createKey(`extend-expired-${suffix}`, 2000)
  const key = await createKey(`extend-active-${suffix}`, 40 * day)

  await expect
    .poll(async () => (await metadata(expired.id)).status)
    .toBe("Expired")
  await page.goto("/keys")
  await page.getByLabel("Search keys", { exact: true }).fill(suffix)
  const actionsFor = ({ name }: { name: string }) =>
    page.getByRole("button", { name: `Actions for ${name}`, exact: true })
  const extendItem = page.getByRole("menuitem", {
    name: "Extend expiry",
    exact: true,
  })
  const dialog = page.getByRole("dialog", { name: "Extend expiry" })
  const keep = dialog.getByRole("radio", { name: "Keep the current secret" })
  const rotate = dialog.getByRole("radio", { name: "Also rotate the secret" })
  const duration = dialog.getByRole("combobox", { name: "New expiration" })

  await actionsFor(permanent).click()
  await expect(page.getByRole("menuitem", { name: "Revoke" })).toBeVisible()
  await expect(extendItem).toHaveCount(0)
  await page.keyboard.press("Escape")
  // The menu returns focus after it closes; focusing another key first would race.
  await expect(actionsFor(permanent)).toBeFocused()

  // Extend without rotating, using only the keyboard.
  await actionsFor(key).focus()
  await page.keyboard.press("Enter")
  await expect(extendItem).toBeVisible()
  await page.keyboard.press("ArrowDown")
  await expect(extendItem).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(dialog).toBeVisible()
  await expect(keep).toBeChecked()
  await expect(duration).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(
    page.getByRole("option", { name: "30 days", exact: true }),
  ).toBeDisabled()
  await page.getByRole("option", { name: "1 year", exact: true }).press("Enter")
  await expect(duration).toContainText("1 year")
  await expect(dialog).toContainText(
    "before the current expiry are unavailable",
  )
  await page.setViewportSize({ width: 390, height: 844 })
  expect(
    await dialog.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect()
      return (
        left >= 0 &&
        right <= window.innerWidth &&
        element.scrollWidth <= element.clientWidth + 1
      )
    }),
  ).toBe(true)
  await page.setViewportSize({ width: 1440, height: 1000 })
  const extending = page.waitForResponse(`**/api/keys/${key.id}/extend`)
  await dialog.getByRole("button", { name: "Extend expiry" }).press("Enter")
  const extended = await (await extending).json()
  expect(extended).not.toHaveProperty("secret")
  expect(
    Math.abs(new Date(extended.expiresAt).getTime() - Date.now() - 365 * day),
  ).toBeLessThan(60000)
  await expect(dialog).toHaveCount(0)
  await expect(
    page.getByText("Expiry extended. The current secret keeps working.", {
      exact: true,
    }),
  ).toBeVisible()
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveCount(0)
  await expect(actionsFor(key)).toBeFocused()
  expect(await authenticates(key.username, key.secret)).toBe(200)

  // Extend and rotate in one request.
  await actionsFor(key).click()
  await extendItem.click()
  await expect(duration).toContainText("1 year")
  await duration.click()
  await page.getByRole("option", { name: "No expiration", exact: true }).click()
  await rotate.check()
  await expect(dialog).toContainText("old secret stops working immediately")
  await dialog.getByRole("button", { name: "Extend and rotate" }).click()
  await expect(
    page.getByRole("heading", { name: "Save your key secret" }),
  ).toBeVisible()
  const replacement = await page
    .getByLabel("Key secret", { exact: true })
    .inputValue()
  expect(replacement !== key.secret).toBe(true)
  await page
    .getByRole("button", { name: "I saved the secret", exact: true })
    .click()
  await expect(
    page
      .locator(`tr[data-key-id="${key.id}"]`)
      .getByText("Never", { exact: true })
      .last(),
  ).toBeVisible()
  await expect(actionsFor(key)).toBeFocused()
  expect(await authenticates(key.username, key.secret)).toBe(401)
  expect(await authenticates(key.username, replacement)).toBe(200)

  // An expired key can only be extended with a new secret.
  await actionsFor(expired).click()
  await extendItem.click()
  await expect(keep).toBeDisabled()
  await expect(rotate).toBeChecked()
  await expect(dialog).toContainText("because this key has expired")
  // A failed request must not show credentials or silently close the dialog.
  await page.route(`**/api/keys/${expired.id}/extend`, (route) =>
    route.fulfill({
      status: 409,
      json: { error: "Extension temporarily blocked for test" },
    }),
  )
  await dialog.getByRole("button", { name: "Extend and rotate" }).click()
  await expect(
    page.getByText("Extension temporarily blocked for test", { exact: true }),
  ).toBeVisible()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("alert")).toHaveCount(0)
  await expect(page.getByLabel("Key secret", { exact: true })).toHaveCount(0)
  await page.unroute(`**/api/keys/${expired.id}/extend`)
  await dialog.getByRole("button", { name: "Extend and rotate" }).click()
  const renewed = await page
    .getByLabel("Key secret", { exact: true })
    .inputValue()
  await page
    .getByRole("button", { name: "I saved the secret", exact: true })
    .click()
  await expect(
    page
      .locator(`tr[data-key-id="${expired.id}"]`)
      .getByText("Active", { exact: true }),
  ).toBeVisible()
  expect(await authenticates(expired.username, expired.secret)).toBe(401)
  expect(await authenticates(expired.username, renewed)).toBe(200)

  await page.goto("/activity")
  await page.getByLabel("Search activity", { exact: true }).fill(key.name)
  await expect(
    page.getByText("Extended automation key", { exact: true }),
  ).toHaveCount(2)
  await expect(
    page.getByText(/Expiry changed from .+ Secret unchanged\./),
  ).toHaveCount(1)
  await expect(
    page.getByText(/Expiry changed from .+ to Never\. Secret rotated\./),
  ).toHaveCount(1)
})

for (const { duration, rotate, expired, message, placeholder } of [
  {
    duration: "1 year",
    rotate: false,
    expired: false,
    message:
      "The expiry may already have changed. Check the current expiry before trying again.",
    placeholder: "Choose a new expiration",
  },
  {
    duration: "1 year",
    rotate: true,
    expired: false,
    message:
      "The key may already have a new secret, and the old one may have stopped working. Close this and use Rotate to get a new secret.",
    placeholder: "Choose a new expiration",
  },
  {
    duration: "No expiration",
    rotate: true,
    expired: false,
    message:
      "The key may already have a new secret, and the old one may have stopped working. Close this and use Rotate to get a new secret.",
    placeholder: "Nothing to extend",
  },
  {
    duration: "1 year",
    rotate: true,
    expired: true,
    message:
      "The key may already have a new secret, and the old one stays blocked. Close this and use Rotate to get a new secret.",
    placeholder: "Choose a new expiration",
  },
])
  test(`lost reply after extending ${expired ? "an expired" : "a"} key to ${duration} ${rotate ? "with" : "without"} rotation asks before trying again`, async ({
    page,
  }) => {
    test.skip(
      !process.env.TEST_ADMIN_PASSWORD,
      "Set TEST_ADMIN_PASSWORD to enable key browser checks",
    )
    const { suffix, createKey, authenticates, metadata } = await setUpKeys(page)
    const key = await createKey(
      `extend-lost-${suffix}`,
      expired ? 1500 : 5 * day,
    )
    if (expired)
      await expect
        .poll(async () => (await metadata(key.id)).status)
        .toBe("Expired")
    await page.goto("/keys")
    await page.getByLabel("Search keys", { exact: true }).fill(key.name)
    const actions = page.getByRole("button", {
      name: `Actions for ${key.name}`,
      exact: true,
    })
    await actions.click()
    await page.getByRole("menuitem", { name: "Extend expiry" }).click()
    const dialog = page.getByRole("dialog", { name: "Extend expiry" })
    const select = dialog.getByRole("combobox", { name: "New expiration" })
    const submit = dialog.getByRole("button", {
      name: rotate ? "Extend and rotate" : "Extend expiry",
    })
    const currentExpiry = dialog.getByRole("definition").first()
    const previousExpiry = await currentExpiry.innerText()
    await select.click()
    await page.getByRole("option", { name: duration, exact: true }).click()
    if (rotate)
      await dialog
        .getByRole("radio", { name: "Also rotate the secret" })
        .check()

    // The server commits, but the browser never gets the reply.
    let requests = 0
    await page.route(`**/api/keys/${key.id}/extend`, async (route) => {
      requests++
      await route.fetch()
      await route.abort()
    })
    await submit.click()
    await expect(currentExpiry).not.toHaveText(previousExpiry)
    const saved = await metadata(key.id)
    if (duration === "No expiration") expect(saved.expiresAt).toBeNull()
    else
      expect(
        Math.abs(new Date(saved.expiresAt).getTime() - Date.now() - 365 * day),
      ).toBeLessThan(60000)

    // Soft with short waits, so one run reports every way this can go wrong.
    const alert = dialog.getByRole("alert")
    const soon = { timeout: 1500 }
    const listedExpiry = await currentExpiry.innerText()
    await expect.soft(select).toHaveText(placeholder, soon)
    await expect.soft(submit).toBeDisabled(soon)
    await expect.soft(alert).toBeFocused(soon)
    // Neither a second click nor a direct form submission may send anything.
    await submit.click({ force: true })
    await page.waitForTimeout(500)
    await dialog
      .locator("form")
      .evaluate((form) => (form as HTMLFormElement).requestSubmit())
    await page.waitForTimeout(500)
    expect.soft(requests, "requests sent").toBe(1)
    expect
      .soft((await metadata(key.id)).expiresAt, "expiry after a second click")
      .toBe(saved.expiresAt)
    await expect.soft(alert).toContainText("No reply from Dockyard.", soon)
    await expect.soft(alert).toContainText(message, soon)
    await expect
      .soft(alert)
      .toContainText(`Current expiry: ${listedExpiry}`, soon)
    expect
      .soft(await authenticates(key.username, key.secret))
      .toBe(rotate ? 401 : 200)
    if (test.info().errors.length) return

    if (placeholder === "Choose a new expiration") {
      await expect(submit).toBeDisabled()
      await select.click()
      await expect(
        page.getByRole("option", { name: "1 year", exact: true }),
      ).toBeDisabled()
      await page
        .getByRole("option", { name: "No expiration", exact: true })
        .click()
      await expect(submit).toBeEnabled()
      await expect(alert).toBeVisible()
    }
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await expect(dialog).toHaveCount(0)
    if (!rotate) return

    // Following the advice gives a working secret.
    await actions.click()
    await page.getByRole("menuitem", { name: "Rotate", exact: true }).click()
    await page.getByRole("button", { name: "Rotate key", exact: true }).click()
    const secret = await page
      .getByLabel("Key secret", { exact: true })
      .inputValue()
    expect(await authenticates(key.username, secret)).toBe(200)
  })

test("unsaved extensions with no usable reply can be tried again", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable key browser checks",
  )
  const { suffix, createKey, authenticates, metadata } = await setUpKeys(page)
  const expired = await createKey(`extend-unsaved-expired-${suffix}`, 1500)
  const active = await createKey(`extend-unsaved-active-${suffix}`, 5 * day)
  await expect
    .poll(async () => (await metadata(expired.id)).status)
    .toBe("Expired")
  await page.goto("/keys")
  await page.getByLabel("Search keys", { exact: true }).fill(suffix)
  const dialog = page.getByRole("dialog", { name: "Extend expiry" })
  const alert = dialog.getByRole("alert")
  const select = dialog.getByRole("combobox", { name: "New expiration" })
  const submit = dialog.getByRole("button", { name: "Extend and rotate" })
  const open = async (key: { name: string }) => {
    await page
      .getByRole("button", { name: `Actions for ${key.name}`, exact: true })
      .click()
    await page.getByRole("menuitem", { name: "Extend expiry" }).click()
  }

  // Dropped before it reaches the server. The key list cannot be refreshed yet.
  await open(expired)
  await page.route(`**/api/keys/${expired.id}/extend`, (route) => route.abort())
  await page.route("**/api/keys", (route) => route.abort())
  await submit.click()
  await expect(alert).toContainText("Checking the current expiry…")
  await expect(submit).toBeDisabled()
  await page.unroute("**/api/keys")
  await expect(alert).toContainText(
    "The key is still expired, so the change was probably not saved. Try again to get a new secret.",
  )
  await expect(select).toContainText("90 days")
  await page.unroute(`**/api/keys/${expired.id}/extend`)
  await submit.click()
  const renewed = await page
    .getByLabel("Key secret", { exact: true })
    .inputValue()
  expect(await authenticates(expired.username, renewed)).toBe(200)
  await page
    .getByRole("button", { name: "I saved the secret", exact: true })
    .click()

  // A proxy error page is not a usable reply either.
  await open(active)
  await dialog.getByRole("radio", { name: "Also rotate the secret" }).check()
  await page.route(`**/api/keys/${active.id}/extend`, (route) =>
    route.fulfill({
      status: 502,
      contentType: "text/html",
      body: "<h1>Bad gateway</h1>",
    }),
  )
  await submit.click()
  await expect(alert).toContainText(
    "The expiry has not changed, so you can try again. If the old secret has stopped working, close this and use Rotate to get a new secret.",
  )
  await expect(select).toContainText("90 days")
  await expect(submit).toBeEnabled()
  expect(await authenticates(active.username, active.secret)).toBe(200)
})

async function openExtendDialog(page: Page, key: { name: string }) {
  await page.goto("/keys")
  await page.getByLabel("Search keys", { exact: true }).fill(key.name)
  await page
    .getByRole("button", { name: `Actions for ${key.name}`, exact: true })
    .click()
  await page.getByRole("menuitem", { name: "Extend expiry" }).click()
  const dialog = page.getByRole("dialog", { name: "Extend expiry" })
  return {
    dialog,
    alert: dialog.getByRole("alert"),
    select: dialog.getByRole("combobox", { name: "New expiration" }),
    submit: dialog.getByRole("button", { name: "Extend expiry" }),
  }
}

test("extending a key never starts with no expiration", async ({ page }) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable key browser checks",
  )
  const { suffix, createKey, metadata } = await setUpKeys(page)
  const key = await createKey(`extend-long-${suffix}`, 365.5 * day)
  let requests = 0
  await page.route(`**/api/keys/${key.id}/extend`, (route) => {
    requests++
    return route.continue()
  })
  const { dialog, select, submit } = await openExtendDialog(page, key)
  await expect(select).toHaveText("Choose a new expiration")
  await expect(select).toHaveAccessibleDescription(
    /"No expiration" is the only longer choice/,
  )
  await expect(dialog.getByText("New expiry", { exact: true })).toHaveCount(0)
  await expect(submit).toBeDisabled()
  await expect(submit).toHaveAccessibleDescription(
    "To extend this key, choose a new expiration above.",
  )
  await dialog
    .locator("form")
    .evaluate((form) => (form as HTMLFormElement).requestSubmit())
  await page.waitForTimeout(500)
  expect(requests).toBe(0)
  expect((await metadata(key.id)).expiresAt).toBe(key.expiresAt)

  // The user can still choose it.
  await select.click()
  await page.getByRole("option", { name: "No expiration", exact: true }).click()
  await expect(submit).toBeEnabled()
  await expect(submit).toHaveAccessibleDescription("")
  await submit.click()
  await expect(dialog).toHaveCount(0)
  expect(requests).toBe(1)
  expect((await metadata(key.id)).expiresAt).toBeNull()
})

test("a readable server error keeps the advice and never picks a longer duration", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable key browser checks",
  )
  const { suffix, createKey, metadata } = await setUpKeys(page)
  const saved = await createKey(`extend-500-saved-${suffix}`, 5 * day)
  const unsaved = await createKey(`extend-500-unsaved-${suffix}`, 5 * day)
  const error = "Something went wrong. Check the service logs and try again."
  const advice =
    "The expiry may already have changed. Check the current expiry before trying again."
  let requests = 0
  for (const key of [saved, unsaved])
    await page.route(`**/api/keys/${key.id}/extend`, async (route) => {
      requests++
      if (key === saved) await route.fetch()
      await route.fulfill({ status: 500, json: { error } })
    })

  // The change was saved before the error.
  let { dialog, alert, select, submit } = await openExtendDialog(page, saved)
  await select.click()
  await page.getByRole("option", { name: "1 year", exact: true }).click()
  await submit.click()
  await expect(alert).toContainText(error)
  await expect(alert).toContainText(advice)
  await expect(alert).toContainText("Current expiry:")
  await expect(alert).not.toContainText("No reply from Dockyard.")
  await expect(select).toHaveText("Choose a new expiration")
  await expect(submit).toBeDisabled()
  const { expiresAt } = await metadata(saved.id)
  expect(expiresAt).not.toBe(saved.expiresAt)
  await submit.click({ force: true })
  await dialog
    .locator("form")
    .evaluate((form) => (form as HTMLFormElement).requestSubmit())
  await page.waitForTimeout(500)
  expect(requests).toBe(1)
  expect((await metadata(saved.id)).expiresAt).toBe(expiresAt)

  // The change was not saved, so the same choice can be sent again.
  ;({ dialog, alert, select, submit } = await openExtendDialog(page, unsaved))
  await submit.click()
  await expect(alert).toContainText(error)
  await expect(alert).toContainText(advice)
  await expect(alert).toContainText("Current expiry:")
  await expect(select).toContainText("90 days")
  await expect(submit).toBeEnabled()
  expect((await metadata(unsaved.id)).expiresAt).toBe(unsaved.expiresAt)
  await page.unroute(`**/api/keys/${unsaved.id}/extend`)
  await submit.click()
  await expect(dialog).toHaveCount(0)
  expect(
    Math.abs(
      new Date((await metadata(unsaved.id)).expiresAt).getTime() -
        Date.now() -
        90 * day,
    ),
  ).toBeLessThan(60000)
})

for (const { reply, message } of [
  { reply: "a lost reply", message: "No reply from Dockyard." },
  { reply: "a server error", message: "Something went wrong." },
])
  test(`${reply} while extending on a short phone shows the message with the buttons`, async ({
    page,
  }) => {
    test.skip(
      !process.env.TEST_ADMIN_PASSWORD,
      "Set TEST_ADMIN_PASSWORD to enable key browser checks",
    )
    const { suffix, createKey } = await setUpKeys(page)
    const key = await createKey(`extend-short-${suffix}`, 5 * day)
    await page.setViewportSize({ width: 375, height: 667 })
    const { dialog, alert, select, submit } = await openExtendDialog(page, key)
    const cancel = dialog.getByRole("button", { name: "Cancel" })
    const expectMessageAndButtons = async () => {
      await expect(alert).toBeInViewport({ ratio: 1 })
      await expect(cancel).toBeInViewport({ ratio: 1 })
      await expect(submit).toBeInViewport({ ratio: 1 })
      await expect
        .poll(() =>
          dialog.evaluate(
            (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
          ),
        )
        .toBeLessThan(1)
      await expect(alert).toBeFocused()
    }
    let save = true
    await page.route(`**/api/keys/${key.id}/extend`, async (route) => {
      if (save) await route.fetch()
      if (reply === "a lost reply") await route.abort()
      else await route.fulfill({ status: 500, json: { error: message } })
    })

    // The key list cannot be refreshed yet, so the message changes later.
    const blockList = () =>
      page.route("**/api/keys", (route) => route.abort("connectionfailed"))
    save = false
    await blockList()
    await submit.click()
    await expect(alert).toContainText(message)
    await expect(alert).toContainText("Checking the current expiry…")
    await expectMessageAndButtons()

    // A late refresh must not move the dialog after the user scrolled it.
    await dialog.hover()
    await page.mouse.wheel(0, -2000)
    await expect.poll(() => dialog.evaluate((el) => el.scrollTop)).toBe(0)
    await page.unroute("**/api/keys")
    await page.evaluate(() => {
      window.dispatchEvent(new Event("visibilitychange"))
    })
    await expect(alert).toContainText("Current expiry:")
    await page.waitForTimeout(300)
    expect(await dialog.evaluate((el) => el.scrollTop)).toBe(0)

    // Trying again shows the message and buttons again, also once it changes.
    save = true
    await select.click()
    await page.getByRole("option", { name: "1 year", exact: true }).click()
    await blockList()
    await submit.click()
    await expect(alert).toContainText("Checking the current expiry…")
    await expectMessageAndButtons()
    await page.unroute("**/api/keys")
    await page.evaluate(() => {
      window.dispatchEvent(new Event("visibilitychange"))
    })
    await expect(alert).toContainText("Current expiry:")
    await expect(submit).toBeDisabled()
    await expect(submit).toHaveAccessibleDescription(
      "To extend this key, choose a new expiration above.",
    )
    await expectMessageAndButtons()
  })

test("image and project deletion require typed confirmation, survive errors, and stay deleted", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable deletion browser checks",
  )
  const base = process.env.TEST_APP_URL ?? "http://localhost:3000"
  const headers = { Origin: new URL(base).origin }
  const login = await page.request.post(`${base}/api/auth/login`, {
    headers,
    data: {
      username: process.env.TEST_ADMIN_USERNAME ?? "admin",
      password: process.env.TEST_ADMIN_PASSWORD!,
    },
  })
  expect(login.status()).toBe(200)
  const project = `delete-browser-${Date.now().toString(36)}`
  const image = `${project}/app`
  expect(
    (
      await page.request.post(`${base}/api/projects`, {
        headers,
        data: { name: project, visibility: "public" },
      })
    ).status(),
  ).toBe(201)
  expect(
    (
      await page.request.post(`${base}/api/repositories`, {
        headers,
        data: { name: image, visibility: "public" },
      })
    ).status(),
  ).toBe(201)
  await page.goto(`/projects/${project}/images/app`)
  await page.getByRole("tab", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Delete image", exact: true }).click()
  const imageDialog = page.getByRole("dialog", { name: "Delete this image?" })
  const deleteImage = imageDialog.getByRole("button", {
    name: "Delete image",
    exact: true,
  })
  await expect(deleteImage).toBeDisabled()
  await imageDialog
    .getByLabel("Confirm image name", { exact: true })
    .fill("wrong")
  await expect(deleteImage).toBeDisabled()
  await imageDialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await page.getByRole("button", { name: "Delete image", exact: true }).click()
  await expect(
    imageDialog.getByLabel("Confirm image name", { exact: true }),
  ).toHaveValue("")
  await imageDialog
    .getByLabel("Confirm image name", { exact: true })
    .fill(image)
  await expect(deleteImage).toBeEnabled()
  await page.setViewportSize({ width: 320, height: 844 })
  expect(
    await imageDialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true)
  await page.route(`**/api/repositories/${image}`, (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({
          status: 503,
          json: { error: "Deletion test registry unavailable" },
        })
      : route.continue(),
  )
  await deleteImage.click()
  await expect(
    page.getByText("Deletion test registry unavailable", { exact: true }),
  ).toBeVisible()
  await expect(imageDialog).toBeVisible()
  await expect(
    imageDialog.getByLabel("Confirm image name", { exact: true }),
  ).toHaveValue(image)
  await page.unroute(`**/api/repositories/${image}`)
  await deleteImage.click()
  await expect(page).toHaveURL(new RegExp(`/projects/${project}$`))
  await expect(
    page.getByRole("link", { name: "app", exact: true }),
  ).toHaveCount(0)
  expect(
    (await page.request.get(`${base}/api/repositories/${image}`)).status(),
  ).toBe(404)
  await page.getByRole("tab", { name: "Project settings", exact: true }).click()
  await page
    .getByRole("button", { name: "Delete project", exact: true })
    .click()
  const projectDialog = page.getByRole("dialog", {
    name: "Delete this project?",
  })
  const deleteProject = projectDialog.getByRole("button", {
    name: "Delete project",
    exact: true,
  })
  await expect(deleteProject).toBeDisabled()
  await projectDialog
    .getByLabel("Confirm project name", { exact: true })
    .fill(project)
  await deleteProject.click()
  await expect(page).toHaveURL(/\/projects$/)
  await page.reload()
  await expect(
    page.getByRole("heading", { name: project, exact: true }),
  ).toHaveCount(0)
  expect(
    (await page.request.get(`${base}/api/projects/${project}`)).status(),
  ).toBe(404)
})

test("image and tag pull counts appear in detail, project lists, and image grids without counting UI reads", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD || !process.env.REGISTRY_WEBHOOK_SECRET,
    "Set test admin and registry webhook credentials for pull-count browser checks",
  )
  const base = process.env.TEST_APP_URL ?? "http://localhost:3000"
  const origin = { Origin: new URL(base).origin }
  const username = process.env.TEST_ADMIN_USERNAME ?? "admin"
  expect(
    (
      await page.request.post(`${base}/api/auth/login`, {
        headers: origin,
        data: { username, password: process.env.TEST_ADMIN_PASSWORD! },
      })
    ).status(),
  ).toBe(200)
  const project = `pull-browser-${Date.now().toString(36)}`
  const image = `${project}/app`
  expect(
    (
      await page.request.post(`${base}/api/projects`, {
        headers: origin,
        data: { name: project, visibility: "public" },
      })
    ).status(),
  ).toBe(201)
  expect(
    (
      await page.request.post(`${base}/api/repositories`, {
        headers: origin,
        data: { name: image, visibility: "public" },
      })
    ).status(),
  ).toBe(201)
  const issuing = await page.request.get(
    `${base}/api/registry/token?service=dockyard-registry&scope=${encodeURIComponent(`repository:${image}:pull,push`)}`,
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`${username}:${process.env.TEST_ADMIN_PASSWORD!}`).toString("base64")}`,
      },
    },
  )
  expect(issuing.status()).toBe(200)
  const registryHeaders = {
    Authorization: `Bearer ${(await issuing.json()).token}`,
  }
  const config = JSON.stringify({
    architecture: "arm64",
    os: "linux",
    config: {},
    rootfs: { type: "layers", diff_ids: [] },
  })
  const configDigest = `sha256:${createHash("sha256").update(config).digest("hex")}`
  const upload = await page.request.post(`${base}/v2/${image}/blobs/uploads/`, {
    headers: registryHeaders,
  })
  expect(upload.status()).toBe(202)
  const location = new URL(upload.headers().location, base)
  location.searchParams.set("digest", configDigest)
  expect(
    (
      await page.request.put(location.toString(), {
        headers: {
          ...registryHeaders,
          "Content-Type": "application/octet-stream",
        },
        data: config,
      })
    ).status(),
  ).toBe(201)
  const mediaType = "application/vnd.oci.image.manifest.v1+json"
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType,
    config: {
      mediaType: "application/vnd.oci.image.config.v1+json",
      digest: configDigest,
      size: Buffer.byteLength(config),
    },
    layers: [],
  })
  const digest = `sha256:${createHash("sha256").update(manifest).digest("hex")}`
  for (const tag of ["latest", "stable"])
    expect(
      (
        await page.request.put(`${base}/v2/${image}/manifests/${tag}`, {
          headers: { ...registryHeaders, "Content-Type": mediaType },
          data: manifest,
        })
      ).status(),
    ).toBe(201)
  const events = [
    ...Array.from({ length: 5 }, () => "latest"),
    ...Array.from({ length: 7 }, () => "stable"),
  ].map((tag) => ({
    id: randomUUID(),
    action: "pull",
    timestamp: new Date().toISOString(),
    request: { method: "GET", useragent: "Docker/browser-test" },
    target: { repository: image, tag, digest, mediaType },
  }))
  expect(
    (
      await page.request.post(`${base}/api/registry/events`, {
        headers: {
          Authorization: `Bearer ${process.env.REGISTRY_WEBHOOK_SECRET!}`,
        },
        data: { events },
      })
    ).status(),
  ).toBe(200)
  await page.goto(`/projects/${project}/images/app`)
  await expect(page.getByLabel("Image pull count", { exact: true })).toHaveText(
    "12 pulls",
  )
  await expect(
    page.getByLabel("Pulls for tag latest", { exact: true }),
  ).toHaveText("5 pulls")
  await expect(
    page.getByLabel("Pulls for tag stable", { exact: true }),
  ).toHaveText("7 pulls")
  await page.goto(`/projects/${project}`)
  await expect(
    page.getByLabel(`Pulls for image ${image}`, { exact: true }),
  ).toHaveText("12 pulls")
  await page.goto("/repositories")
  await page.getByRole("textbox", { name: "Search images" }).fill(image)
  await expect(
    page.getByLabel(`Pulls for image ${image}`, { exact: true }),
  ).toHaveText("12 pulls")
  await page.getByRole("button", { name: "Grid view" }).click()
  await expect(
    page.getByLabel(`Pulls for image ${image}`, { exact: true }),
  ).toHaveText("12 pulls")
  await page.getByRole("combobox", { name: "Sort images" }).click()
  await page.getByRole("option", { name: "Most pulls", exact: true }).click()
  await page.setViewportSize({ width: 320, height: 844 })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
  const afterBrowsing = await page.request.get(
    `${base}/api/repositories/${image}`,
  )
  expect(afterBrowsing.status()).toBe(200)
  expect((await afterBrowsing.json()).repository.pullCount).toBe(12)
})

test("project and repository photos/logos and multiline descriptions can be edited without touching container tags", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD for logo browser checks",
  )
  const base = process.env.TEST_APP_URL ?? "http://localhost:3000"
  const origin = { Origin: new URL(base).origin }
  expect(
    (
      await page.request.post(`${base}/api/auth/login`, {
        headers: origin,
        data: {
          username: process.env.TEST_ADMIN_USERNAME ?? "admin",
          password: process.env.TEST_ADMIN_PASSWORD!,
        },
      })
    ).status(),
  ).toBe(200)
  const project = `upload-browser-${Date.now().toString(36)}`
  const image = `${project}/app`
  await page.goto("/projects")
  await page.getByRole("button", { name: "New project", exact: true }).click()
  await page.getByLabel("Project name", { exact: true }).fill(project)
  await page
    .getByLabel("Description", { exact: true })
    .fill("Project summary\nRelease and deployment notes.")
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click()
  await expect(
    page.getByRole("heading", { name: project, exact: true }),
  ).toBeVisible()
  await page
    .getByRole("button", { name: "Edit description", exact: true })
    .click()
  const projectEditor = page.getByRole("dialog", {
    name: "Project description",
    exact: true,
  })
  const projectDescription =
    "Project notes\n" + "Multiline project documentation. ".repeat(25)
  await projectEditor
    .getByLabel("Description", { exact: true })
    .fill(projectDescription)
  await projectEditor
    .getByRole("button", { name: "Save description", exact: true })
    .click()
  await expect(
    page.getByText("Project description saved.", { exact: true }),
  ).toBeVisible()
  const png = await sharp({
    create: { width: 900, height: 600, channels: 4, background: "#44dd99" },
  })
    .png()
    .toBuffer()
  await page
    .getByRole("button", { name: "Upload photo/logo", exact: true })
    .click()
  const projectLogo = page.getByRole("dialog", {
    name: "Project photo/logo",
    exact: true,
  })
  await projectLogo
    .getByLabel("Photo/logo file", { exact: true })
    .setInputFiles({
      name: "project-logo.png",
      mimeType: "image/png",
      buffer: png,
    })
  await expect(
    projectLogo.getByAltText("Selected photo/logo preview", { exact: true }),
  ).toBeVisible()
  await projectLogo
    .getByRole("button", { name: "Save photo/logo", exact: true })
    .click()
  await expect(
    page.getByText("Project logo saved.", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByAltText(`${project} logo`, { exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "New image", exact: true }).click()
  await page.getByLabel("Image name", { exact: true }).fill("app")
  await page
    .getByLabel("Description", { exact: false })
    .fill("Initial image notes\nPurpose and usage.")
  await page.getByRole("button", { name: "Create image", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: image, exact: true }),
  ).toBeVisible()
  await page
    .getByRole("button", { name: "Edit description", exact: true })
    .click()
  const imageEditor = page.getByRole("dialog", {
    name: "Image description",
    exact: true,
  })
  const description =
    "Image notes\n" + "Environment variables and release guidance. ".repeat(25)
  await imageEditor.getByLabel("Description", { exact: true }).fill(description)
  await imageEditor
    .getByRole("button", { name: "Save description", exact: true })
    .click()
  await expect(
    page.getByText("Image description saved.", { exact: true }),
  ).toBeVisible()
  await page
    .getByRole("button", { name: "Upload photo/logo", exact: true })
    .click()
  const dialog = page.getByRole("dialog", {
    name: "Image photo/logo",
    exact: true,
  })
  await dialog
    .getByLabel("Photo/logo file", { exact: true })
    .setInputFiles({ name: "app-logo.png", mimeType: "image/png", buffer: png })
  await page.setViewportSize({ width: 320, height: 844 })
  expect(
    await dialog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true)
  await dialog
    .getByRole("button", { name: "Save photo/logo", exact: true })
    .click()
  await expect(
    page.getByText("Image logo saved.", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByAltText(`${image} logo`, { exact: true }),
  ).toBeVisible()
  await page
    .getByRole("button", { name: "Change photo/logo", exact: true })
    .click()
  await dialog.getByLabel("Photo/logo file", { exact: true }).setInputFiles({
    name: "invalid.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" />'),
  })
  await dialog
    .getByRole("button", { name: "Save photo/logo", exact: true })
    .click()
  await expect(dialog.getByRole("alert")).toContainText("PNG, JPEG, or WebP")
  await expect(dialog).toBeVisible()
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  const response = await page.request.get(`${base}/api/repositories/${image}`)
  expect(response.status()).toBe(200)
  const details = await response.json()
  expect(details.repository.description).toBe(description.trim())
  expect(details.repository.visibility).toBe("public")
  expect(details.repository.tagCount).toBe(0)
  expect(details.repository.logoUrl).toMatch(/^\/api\/logos\?/)
  await page.goto("/repositories")
  await page.getByRole("textbox", { name: "Search images" }).fill(image)
  await expect(
    page.getByAltText(`${image} logo`, { exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Grid view" }).click()
  await expect(
    page.getByAltText(`${image} logo`, { exact: true }),
  ).toBeVisible()
  await page.goto(`/projects/${project}/images/app`)
  await page
    .getByRole("button", { name: "Change photo/logo", exact: true })
    .click()
  await dialog.getByRole("button", { name: "Remove logo", exact: true }).click()
  await expect(
    page.getByText("Image logo removed.", { exact: true }),
  ).toBeVisible()
  await expect(page.getByAltText(`${image} logo`, { exact: true })).toHaveCount(
    0,
  )
  await page.request.post(`${base}/api/auth/logout`, { headers: origin })
  await page.reload()
  await expect(
    page.getByRole("button", { name: "Upload photo/logo", exact: true }),
  ).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Edit description", exact: true }),
  ).toHaveCount(0)
})

test("automation resource selects handle fetch failures and empty collections", async ({
  page,
}) => {
  test.skip(
    !process.env.TEST_ADMIN_PASSWORD,
    "Set TEST_ADMIN_PASSWORD to enable key browser checks",
  )
  const base = process.env.TEST_APP_URL ?? "http://localhost:3000"
  const login = await page.request.post(`${base}/api/auth/login`, {
    headers: { Origin: new URL(base).origin },
    data: {
      username: process.env.TEST_ADMIN_USERNAME ?? "admin",
      password: process.env.TEST_ADMIN_PASSWORD!,
    },
  })
  expect(login.status()).toBe(200)
  await page.route("**/api/projects", (route) =>
    route.fulfill({
      json: {
        projects: [],
        ungroupedCount: 0,
        registryHost: new URL(base).host,
        defaultVisibility: "public",
        canWrite: true,
      },
    }),
  )
  let attempts = 0
  await page.route("**/api/repositories", (route) => {
    attempts++
    return attempts <= 2
      ? route.fulfill({ status: 503, json: { error: "Test unavailable" } })
      : route.fulfill({
          json: {
            repositories: [],
            registryHost: new URL(base).host,
            defaultVisibility: "public",
            canWrite: true,
          },
        })
  })
  await page.goto("/keys")
  await page.getByRole("button", { name: "Create key", exact: true }).click()
  await page.getByLabel("Key name", { exact: true }).fill("empty-resource-test")
  await expect(
    page.getByRole("alert").filter({ hasText: "Unable to load images" }),
  ).toBeVisible()
  await expect(
    page.getByRole("combobox", { name: "Grant 1 target", exact: true }),
  ).toBeDisabled()
  await page
    .getByRole("button", { name: "Retry resources", exact: true })
    .click()
  await expect(
    page.getByText("No images available.", { exact: false }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Create key", exact: true }).last(),
  ).toBeDisabled()
  await page
    .getByRole("combobox", { name: "Grant 1 type", exact: true })
    .click()
  await page.getByRole("option", { name: "Project", exact: true }).click()
  await expect(
    page.getByText("No projects available.", { exact: false }),
  ).toBeVisible()
  await expect(
    page.getByRole("combobox", { name: "Grant 1 target", exact: true }),
  ).toBeDisabled()
})
