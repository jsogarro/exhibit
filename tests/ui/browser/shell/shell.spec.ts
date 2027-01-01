import { LOCAL_TOKEN_COOKIE } from "../../../../core/application/local/token"
import { SHELL_STRINGS } from "../../../../ui/strings/shell"
import { expectCleanState, focusRing } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

test.describe("AppShell, skip link, theme no-flash, landmarks, and shortcut sheet", () => {
  test('shell: skip link is first in tab order and reads "Skip to content" with main as target on a shell-only fixture page; the theme cookie gives the right class on the first paint with no flash; with no cookie (System) and colorScheme: dark the first paint is dark with no flash; landmarks exist, / focuses the box, ? opens the sheet, Esc restores focus; expectCleanState on the sheet and X1', async ({
    uiServer,
    page,
    telemetry,
    authenticatedPage,
    browser,
  }, testInfo) => {
    expect(authenticatedPage).toBe(true)
    const appearanceUrl = `${uiServer.url}/settings/appearance`

    // 1. Theme cookie gives the right class on SSR HTML first paint with no flash
    const darkHtmlRes = await fetch(appearanceUrl, {
      headers: { Cookie: `${LOCAL_TOKEN_COOKIE}=${uiServer.token}; theme=dark` },
    })
    expect(darkHtmlRes.status).toBe(200)
    const darkHtml = await darkHtmlRes.text()
    expect(darkHtml).toMatch(/<html[^>]*class="[^"]*\bdark\b[^"]*"/)

    const lightHtmlRes = await fetch(appearanceUrl, {
      headers: { Cookie: `${LOCAL_TOKEN_COOKIE}=${uiServer.token}; theme=light` },
    })
    expect(lightHtmlRes.status).toBe(200)
    const lightHtml = await lightHtmlRes.text()
    expect(lightHtml).toMatch(/<html[^>]*class="[^"]*\blight\b[^"]*"/)

    // 2. System (no cookie) + colorScheme: 'dark' paints dark immediately via prefers-color-scheme
    const darkCtx = await browser.newContext({ colorScheme: "dark" })
    try {
      const darkPage = await darkCtx.newPage()
      await darkPage.goto(uiServer.tokenUrl, { waitUntil: "domcontentloaded" })
      await darkPage.goto(appearanceUrl, { waitUntil: "domcontentloaded" })
      const bg = await darkPage.evaluate(() => window.getComputedStyle(document.body).backgroundColor)
      expect(bg).toBe("rgb(29, 29, 27)")
    } finally {
      await darkCtx.close()
    }

    // 3. Navigate to shell-only fixture page (/settings/appearance)
    await page.goto(appearanceUrl, { waitUntil: "networkidle" })
    await expect(page.getByRole("heading", { level: 1, name: SHELL_STRINGS.appearance.title })).toBeVisible()

    // Skip link is first in tab order and targets #main
    await page.keyboard.press("Tab")
    const skipLink = page.getByTestId("skip-link")
    await expect(skipLink).toBeFocused()
    await expect(skipLink).toHaveText(SHELL_STRINGS.skipToContent)
    await expect(skipLink).toHaveAttribute("href", "#main")
    await focusRing(page)

    // Landmarks exist (banner, search, main; navigation on desktop or compact menu on narrow, no BottomTabs)
    await expect(page.locator("header")).toHaveCount(1)
    await expect(page.getByRole("search")).toHaveCount(1)
    await expect(page.locator("main#main")).toHaveCount(1)
    if (testInfo.project.name === "narrow") {
      await expect(page.getByRole("button", { name: SHELL_STRINGS.nav.menuLabel })).toBeVisible()
    } else {
      await expect(page.getByRole("navigation", { name: SHELL_STRINGS.nav.label })).toBeVisible()
    }

    // Clean state on the appearance page (includes 0 axe violations, 0 CSP, 0 non-self, >=24px targets)
    await expectCleanState(page, "appearance", {
      ready: "main h1",
      telemetry,
      allowMonospace: true,
    })

    // 4. "/" focuses the query box (after moving focus out of the box)
    await page.locator("main h1").click()
    await page.keyboard.press("/")
    await expect(page.getByRole("combobox")).toBeFocused()
    // Esc blurs when empty
    await page.keyboard.press("Escape")
    await expect(page.getByRole("combobox")).not.toBeFocused()

    // 5. "?" opens the shortcut sheet, expectCleanState passes on the sheet, Esc closes and restores focus
    const h1 = page.locator("main h1")
    await h1.focus()
    await page.keyboard.press("?")
    const sheet = page.getByTestId("shortcut-sheet")
    await expect(sheet).toBeVisible()
    await expectCleanState(page, "shell-sheet", {
      ready: '[data-testid="shortcut-sheet"][open]',
      telemetry,
      allowMonospace: true,
    })
    await page.keyboard.press("Escape")
    await expect(sheet).not.toBeVisible()
    await expect(h1).toBeFocused()

    // 6. Browser shortcut Cmd/Ctrl+C is never swallowed (defaultPrevented === false)
    const copyPrevented = await page.evaluate(() => {
      const ev = new KeyboardEvent("keydown", { key: "c", metaKey: true, bubbles: true, cancelable: true })
      window.dispatchEvent(ev)
      return ev.defaultPrevented
    })
    expect(copyPrevented).toBe(false)

    // 7. Turning off single-key shortcuts on Appearance disables / and ?
    await page.getByRole("radio", { name: SHELL_STRINGS.appearance.shortcutsOff }).click()
    await h1.focus()
    await page.keyboard.press("/")
    await expect(page.getByRole("combobox")).not.toBeFocused()
    await page.keyboard.press("?")
    await expect(sheet).not.toBeVisible()
    // Re-enable for cleanliness
    await page.getByRole("radio", { name: SHELL_STRINGS.appearance.shortcutsOn }).click()
  })

  test("shell: MVP shows Search, Library, Add PDFs and Settings while hiding Collections, Dashboards and Ask controls, resolves all visible links, keeps question-shaped queries in keyword search and limits G shortcuts to Home, Library and Sources", async ({
    uiServer,
    page,
    telemetry,
    authenticatedPage,
  }, testInfo) => {
    expect(authenticatedPage).toBe(true)
    const appearanceUrl = `${uiServer.url}/settings/appearance`
    await page.goto(appearanceUrl, { waitUntil: "networkidle" })
    await expect(page.getByRole("heading", { level: 1, name: SHELL_STRINGS.appearance.title })).toBeVisible()

    // 1. Verify visible nav links and MVP absence on desktop and mobile
    const visibleHrefs = new Set<string>()
    if (testInfo.project.name === "narrow") {
      const trigger = page.getByRole("button", { name: SHELL_STRINGS.nav.menuLabel })
      await trigger.click()
      const menu = page.getByRole("menu", { name: SHELL_STRINGS.nav.menuLabel })
      await expect(menu.getByRole("menuitem", { name: SHELL_STRINGS.nav.search })).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: SHELL_STRINGS.nav.chat })).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: SHELL_STRINGS.nav.library })).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: SHELL_STRINGS.nav.addPdfs })).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: SHELL_STRINGS.nav.settings })).toBeVisible()
      await expect(menu.getByRole("menuitem", { name: "Collections" })).toHaveCount(0)
      await expect(menu.getByRole("menuitem", { name: "Dashboards" })).toHaveCount(0)
      const menuHrefs = await menu.locator("a[href]").evaluateAll((els) => els.map((a) => a.getAttribute("href") ?? ""))
      for (const href of menuHrefs) visibleHrefs.add(href)
      await page.keyboard.press("Escape")
    } else {
      const nav = page.getByRole("navigation", { name: SHELL_STRINGS.nav.label })
      await expect(nav.getByRole("link", { name: SHELL_STRINGS.nav.search })).toBeVisible()
      await expect(nav.getByRole("link", { name: SHELL_STRINGS.nav.chat })).toBeVisible()
      await expect(nav.getByRole("link", { name: SHELL_STRINGS.nav.library })).toBeVisible()
      await expect(nav.getByRole("link", { name: "Collections" })).toHaveCount(0)
      await expect(nav.getByRole("link", { name: "Dashboards" })).toHaveCount(0)
      await expect(page.locator("header").getByRole("link", { name: SHELL_STRINGS.nav.addPdfs })).toBeVisible()
      await expect(page.locator("header").getByRole("link", { name: SHELL_STRINGS.nav.settings })).toBeVisible()
      const headerHrefs = await page
        .locator("header a[href]")
        .evaluateAll((els) => els.map((a) => a.getAttribute("href") ?? ""))
      for (const href of headerHrefs) visibleHrefs.add(href)
    }

    expect([...visibleHrefs].toSorted()).toEqual(["/", "/chat", "/library", "/settings/appearance", "/sources"])
    for (const href of visibleHrefs) {
      const status = await page.evaluate(async (target) => (await fetch(target)).status, href)
      expect(status, `visible link ${href} must resolve with 200`).toBe(200)
    }

    // 2. Shortcut sheet includes Go to Library and omits Ask, Collect and unavailable routes
    await page.locator("main h1").click()
    await page.keyboard.press("?")
    const sheet = page.getByTestId("shortcut-sheet")
    await expect(sheet).toBeVisible()
    await expect(sheet).toContainText("Go to Home")
    await expect(sheet).toContainText("Go to Library")
    await expect(sheet).toContainText("Go to Sources")
    await expect(sheet).not.toContainText("Force Ask")
    await expect(sheet).not.toContainText("Force Search")
    await expect(sheet).not.toContainText("Go to Collections")
    await expect(sheet).not.toContainText("Go to Dashboards")
    await expect(sheet).not.toContainText("Collect")
    await page.keyboard.press("Escape")
    await expect(sheet).not.toBeVisible()

    // 3. Hidden G-shortcuts (C, D) do not navigate; G L -> /library, G S -> /sources and G H -> /
    await page.locator("main h1").click()
    for (const key of ["c", "d"]) {
      await page.keyboard.press("g")
      await page.keyboard.press(key)
      await expect(page).toHaveURL(appearanceUrl)
    }
    await page.keyboard.press("g")
    await page.keyboard.press("l")
    await expect(page).toHaveURL(`${uiServer.url}/library`)
    await expect(page.getByRole("heading", { level: 1, name: "Library" })).toBeVisible()
    await expectCleanState(page, "library-via-gl", { ready: "main h1", telemetry })

    await page.locator("main h1").click()
    await page.keyboard.press("g")
    await page.keyboard.press("s")
    await expect(page).toHaveURL(`${uiServer.url}/sources`)
    await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()
    await expectCleanState(page, "sources-via-gs", { ready: "main h1", telemetry })

    await page.locator("main h1").click()
    await page.keyboard.press("g")
    await page.keyboard.press("h")
    await expect(page).toHaveURL(`${uiServer.url}/`)

    // 4. Ask toggle/pill absent; Ctrl/Cmd+Enter does not trigger Ask; question-shaped query stays keyword search
    const box = page.getByRole("combobox").first()
    await expect(page.getByRole("button", { name: "Ask", exact: true })).toHaveCount(0)
    await expect(page.getByTestId("ask-mode-pill")).toHaveCount(0)

    const postRequests: string[] = []
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/v1/search") {
        postRequests.push(req.url())
      }
    })

    await box.fill("What happened to household debt?")
    await expect(page.getByTestId("ask-mode-pill")).toHaveCount(0)
    await box.press("Control+Enter")
    await box.press("Meta+Enter")
    expect(page.url()).not.toContain("ask=")

    const kwRes = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/v1/search")
    await box.press("Enter")
    const response = await kwRes
    expect(new URL(response.url()).searchParams.get("mode")).toBe("keyword")
    expect(new URL(page.url()).searchParams.get("q")).toBe("What happened to household debt?")
    expect(postRequests).toEqual([])
  })
})
