import { existsSync, readdirSync } from "node:fs"
import * as path from "node:path"

import { expect, test } from "../../harness/fixtures"
import { expectCleanState } from "../../harness/clean-state"
import { SHELL_FIXTURE_SENTINELS } from "../../fixtures/shell/seed"
import { SHELL_STRINGS } from "../../../../ui/strings/shell"

function nextSegments(segs: readonly string[], dirName: string): readonly string[] {
  return dirName.startsWith("(") && dirName.endsWith(")") ? segs : [...segs, dirName]
}

function discoverGalleryRoutes(rootDir = process.cwd()): string[] {
  const galleryDir = path.join(rootDir, "app/(gallery)")
  if (!existsSync(galleryDir)) return []
  const routes: string[] = []

  const walk = (dir: string, segs: readonly string[]): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), nextSegments(segs, entry.name))
      } else if (entry.name === "page.tsx") {
        routes.push(segs.length === 0 ? "/" : `/${segs.join("/")}`)
      }
    }
  }

  walk(galleryDir, [])
  return routes.toSorted()
}

test.describe("UI-1 authentication boundary and X1", () => {
  test("UI-1: without the cookie every route renders X1 and leaks no catalog text", async ({
    uiServer,
    browser,
  }) => {
    const routes = discoverGalleryRoutes()
    expect(routes.length).toBeGreaterThan(0)

    const forbiddenStrings = [
      SHELL_FIXTURE_SENTINELS.sourceName,
      ...SHELL_FIXTURE_SENTINELS.documentTitles,
      ...SHELL_FIXTURE_SENTINELS.itemTitles,
    ]

    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      for (const routePath of routes) {
        const htmlRes = await fetch(`${uiServer.url}${routePath}`)
        expect(htmlRes.status, `HTML GET ${routePath} without cookie must be 401`).toBe(401)
        const htmlBody = await htmlRes.text()
        for (const secret of forbiddenStrings) {
          expect(htmlBody, `HTML of ${routePath} leaked "${secret}"`).not.toContain(secret)
        }

        const rscRes = await fetch(`${uiServer.url}${routePath}?_rsc=`, {
          headers: { RSC: "1" },
        })
        const rscBody = await rscRes.text()
        expect(
          rscRes.status === 401 || rscBody.includes("NEXT_HTTP_ERROR_FALLBACK;401"),
          `RSC ${routePath} must be 401`,
        ).toBe(true)
        for (const secret of forbiddenStrings) {
          expect(rscBody, `RSC of ${routePath} leaked "${secret}"`).not.toContain(secret)
        }

        const navRes = await page.goto(`${uiServer.url}${routePath}`, { waitUntil: "domcontentloaded" })
        expect(navRes?.status()).toBe(401)
        await expect(page.getByTestId("x1-page")).toBeVisible()
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(SHELL_STRINGS.x1.heading)
        await expect(page.locator("header, nav")).toHaveCount(0)
        await expectCleanState(page, "X1", { ready: '[data-testid="x1-page"]' })
      }
    } finally {
      await context.close()
    }
  })

  test("UI-1: after the 303 from the token URL the address bar holds no token", async ({
    uiServer,
    browser,
  }) => {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      const consoleLines: string[] = []
      page.on("console", (msg) => {
        consoleLines.push(msg.text())
      })

      await page.goto(uiServer.tokenUrl, { waitUntil: "domcontentloaded" })
      expect(page.url()).toBe(`${uiServer.url}/`)
      expect(page.url()).not.toContain("token")
      expect(page.url()).not.toContain(uiServer.token)

      const storageDump = await page.evaluate(() => JSON.stringify(window.localStorage))
      expect(storageDump).not.toContain(uiServer.token)
      expect(consoleLines.join("\n")).not.toContain(uiServer.token)

      // Cross-site navigation with SameSite=Strict cookie set lands on X1, and Continue opens the deep link
      const crossOriginHost = uiServer.url.replace("127.0.0.1", "localhost")
      await page.goto(`${crossOriginHost}/healthz`, { waitUntil: "domcontentloaded" })
      const targetUrl = `${uiServer.url}/settings/appearance?from=external`
      await page.evaluate((href) => {
        const a = document.createElement("a")
        a.href = href
        a.textContent = "External deep link"
        document.body.appendChild(a)
      }, targetUrl)
      await page.getByRole("link", { name: "External deep link" }).click()
      await page.waitForURL(targetUrl)

      // SameSite=Strict withholds the cookie on cross-site navigation -> X1 renders
      await expect(page.getByTestId("x1-page")).toBeVisible()
      await page.getByRole("link", { name: SHELL_STRINGS.x1.continueLink }).click()
      await page.waitForURL(targetUrl)
      await expect(page.getByRole("heading", { level: 1, name: SHELL_STRINGS.appearance.title })).toBeVisible()
    } finally {
      await context.close()
    }
  })

  test("UI-1: a request without the cookie renders X1 from app/unauthorized.tsx with no shell", async ({
    uiServer,
    browser,
  }) => {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      const res = await page.goto(`${uiServer.url}/settings/appearance`, { waitUntil: "domcontentloaded" })
      expect(res?.status()).toBe(401)
      const x1 = page.getByTestId("x1-page")
      await expect(x1).toBeVisible()
      await expect(x1).toHaveAttribute("data-http-status", "401 Unauthorized")
      await expect(page.locator("header, nav, [role='search']")).toHaveCount(0)
      await expect(page.getByRole("heading", { level: 1 })).toBeFocused()
    } finally {
      await context.close()
    }
  })
})
