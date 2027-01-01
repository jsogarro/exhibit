import * as path from "node:path"

import type { Locator, Page } from "@playwright/test"

import { CHAT_STRINGS } from "../../../../ui/strings/chat"
import { prepareRealWorkerChatFixture, type RealWorkerChatFixture } from "../../fixtures/chat/c6-real-root"
import { collect, expectCleanState, login, type CollectedTelemetry } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"
import { startUiServer } from "../../server/start"

const ANSWERED_SHOT_BY_PROJECT: Readonly<Record<string, string>> = {
  "desktop-light": "02-desktop-light-answered-exhibits.png",
  "desktop-dark": "04-desktop-dark-answered.png",
  narrow: "05-mobile-narrow-chat.png",
}

async function settleTopForFullPageCapture(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        window.scrollTo({ top: 0, left: 0, behavior: "instant" })
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve()
          })
        })
      }),
  )
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const header = document.querySelector("header")
        return {
          scrollY: Math.round(window.scrollY),
          headerTop: header ? Math.round(header.getBoundingClientRect().top) : -1,
        }
      }),
    )
    .toEqual({ scrollY: 0, headerTop: 0 })
}

async function maybeCaptureScreenshot(page: Page, name: string | undefined, fullPage = false): Promise<void> {
  const dir = process.env.EXHIBIT_C6_SCREENSHOT_DIR
  if (!dir || !name) return
  if (fullPage) await settleTopForFullPageCapture(page)
  await page.screenshot({ path: path.join(dir, name), fullPage })
}

async function expectExhibitImagesReady(exhibitCards: Locator): Promise<void> {
  await expect(exhibitCards).toHaveCount(2, { timeout: 25_000 })
  await exhibitCards.nth(0).scrollIntoViewIfNeeded()
  await exhibitCards.nth(1).scrollIntoViewIfNeeded()
  await expect
    .poll(async () =>
      exhibitCards.locator("img").evaluateAll((imgs) =>
        imgs.map((el) => (el instanceof HTMLImageElement && el.complete ? el.naturalWidth : 0)),
      ),
    )
    .toEqual([860, 860])
}

async function verifyPageViewerAndFallback(
  page: Page,
  telemetry: CollectedTelemetry,
  projectName: string,
): Promise<void> {
  const chips = page.getByTestId("chat-citation-chip")
  await expect(chips).toHaveCount(2)

  const chip1 = chips.nth(0)
  await chip1.click()
  const pageViewer = page.getByTestId("chat-page-viewer")
  await expect(pageViewer).toBeVisible()
  await expect(pageViewer.getByTestId("chat-highlight-box")).toHaveCount(1)
  await expect
    .poll(async () =>
      pageViewer
        .getByTestId("chat-page-image")
        .evaluate((el) => (el instanceof HTMLImageElement && el.complete ? el.naturalWidth : 0)),
    )
    .toBe(1020)
  await expectCleanState(page, "c6-real-page-viewer", { ready: '[data-testid="chat-page-viewer"][open]', telemetry })
  if (projectName === "desktop-light") {
    await maybeCaptureScreenshot(page, "03-desktop-light-page-viewer-highlight.png", false)
  }
  await page.keyboard.press("Escape")
  await expect(pageViewer).toHaveCount(0)
  await expect(chip1).toBeFocused()

  const chip2 = chips.nth(1)
  await chip2.click()
  await expect(pageViewer).toBeVisible()
  await expect(pageViewer.getByTestId("chat-highlight-box")).toHaveCount(0)
  await expect(pageViewer).toContainText(CHAT_STRINGS.pageViewer.quoteOnlyNote)
  await expect
    .poll(async () =>
      pageViewer
        .getByTestId("chat-page-image")
        .evaluate((el) => (el instanceof HTMLImageElement && el.complete ? el.naturalWidth : 0)),
    )
    .toBe(1020)
  await page.keyboard.press("Escape")
  await expect(pageViewer).toHaveCount(0)
  await expect(chip2).toBeFocused()
}

async function openCardOnPageAndVerify(
  page: Page,
  card: Locator,
  expected: { readonly itemId: string; readonly versionId: string; readonly threadId: string; readonly pdfPath: string },
): Promise<void> {
  const pdfLink = card.getByRole("link", { name: CHAT_STRINGS.exhibit.openPdf(2) })
  await expect(pdfLink).toHaveAttribute("href", expected.pdfPath)

  await card.getByRole("button", { name: CHAT_STRINGS.exhibit.onPage, exact: true }).click()
  const lightbox = page.locator("dialog.item-lightbox:modal")
  await expect(lightbox).toBeVisible()
  const openedUrl = new URL(page.url())
  expect(openedUrl.searchParams.get("item")).toBe(expected.itemId)
  expect(openedUrl.searchParams.get("version")).toBe(expected.versionId)
  expect(openedUrl.searchParams.get("v")).toBe("page")
  await expect
    .poll(async () =>
      lightbox
        .getByTestId("source-page")
        .evaluate((el) => (el instanceof HTMLImageElement && el.complete ? el.naturalWidth : 0)),
    )
    .toBe(1020)

  await page.goBack()
  await expect(lightbox).toHaveCount(0)
  const backUrl = new URL(page.url())
  expect(backUrl.searchParams.get("thread")).toBe(expected.threadId)
  expect(backUrl.searchParams.get("version")).toBeNull()
}

async function verifyVersionedLightboxAndNoBleed(
  page: Page,
  serverUrl: string,
  fixture: RealWorkerChatFixture,
): Promise<void> {
  const threadId = new URL(page.url()).searchParams.get("thread")
  expect(threadId).toBeTruthy()
  if (!threadId) return

  const pdfPath = `/v1/documents/${fixture.docAId}/versions/${fixture.docADvId}/pdf#page=2`
  const exhibitCards = page.getByTestId("chat-exhibit-card")
  await openCardOnPageAndVerify(page, exhibitCards.nth(0), {
    itemId: fixture.chartItemId,
    versionId: fixture.chartItvId,
    threadId,
    pdfPath,
  })
  await openCardOnPageAndVerify(page, exhibitCards.nth(1), {
    itemId: fixture.tableItemId,
    versionId: fixture.tableItvId,
    threadId,
    pdfPath,
  })

  await page.goto(`${serverUrl}/`, { waitUntil: "domcontentloaded" })
  const tableCell = page.locator(`[role="gridcell"][data-item-id="${fixture.tableItemId}"]`).first()
  await expect(tableCell).toBeVisible()
  await tableCell.focus()
  await tableCell.press("Enter")
  const lightbox = page.locator("dialog.item-lightbox:modal")
  await expect(lightbox).toBeVisible()
  expect(new URL(page.url()).searchParams.get("version")).toBeNull()
}

test.describe("C6 real-worker synthetic browser journey (zero mocked Chat APIs)", () => {
  test("real worker end-to-end: source chips, disclosure, JSON submit, real SSE, verbatim prose, Poppler highlight, quote-only fallback, readable inline chart & table, versioned lightbox cleanup, axe", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000)
    const fixture = await prepareRealWorkerChatFixture()
    const server = await startUiServer({
      templateRoot: fixture.templateRoot,
      configDir: fixture.configDir,
      env: {
        OPENROUTER_API_KEY: "test-placeholder-token-1234",
        CS_CHAT_MAX_USD_PER_TURN: "0.25",
        CS_CHAT_MAX_USD_PER_THREAD: "1.00",
        EXHIBIT_UI_CHAT_RECORDINGS_FILE: fixture.recordingsFile,
      },
    })
    try {
      const telemetry = await collect(page, server.url)
      await login(page, server.tokenUrl)
      telemetry.reset()

      const chatUrl = `${server.url}/chat?docs=${encodeURIComponent(fixture.docAId)},${encodeURIComponent(fixture.docBId)}`
      await page.goto(chatUrl, { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { level: 1, name: CHAT_STRINGS.heading })).toBeVisible()
      await expect(page.getByTestId("chat-selected-source-chip")).toHaveCount(2)
      await expect(page.getByTestId("chat-remote-disclosure")).toBeVisible()

      await page.getByRole("button", { name: CHAT_STRINGS.disclosure.acknowledgeButton }).click()
      await expect(page.getByTestId("chat-remote-disclosure")).toHaveCount(0)

      const composer = page.getByLabel(CHAT_STRINGS.composer.label)
      await composer.click()
      await page.keyboard.type(
        "What explanation does the report give for core inflation and supply chain bottlenecks? Show the chart and table.",
      )
      await page.keyboard.press("Enter")

      const exhibitCards = page.getByTestId("chat-exhibit-card")
      await expectExhibitImagesReady(exhibitCards)
      await expectCleanState(page, "c6-real-answered", { ready: '[data-testid="chat-exhibit-card"]', telemetry })
      await maybeCaptureScreenshot(page, ANSWERED_SHOT_BY_PROJECT[testInfo.project.name], true)

      await verifyPageViewerAndFallback(page, telemetry, testInfo.project.name)
      await verifyVersionedLightboxAndNoBleed(page, server.url, fixture)
      expect(await server.control.gatewayRequests()).toEqual({ count: 2, tasks: ["answer.plan", "answer.write"] })
    } finally {
      await server.stop()
      fixture.cleanup()
    }
  })

  test("default shipped config shows unavailable Chat setup state with zero gateway requests", async ({
    page,
  }, testInfo) => {
    const server = await startUiServer({
      seeds: ["results"],
      configDir: path.join(process.cwd(), "config"),
    })
    try {
      const telemetry = await collect(page, server.url)
      await login(page, server.tokenUrl)
      telemetry.reset()

      await page.goto(`${server.url}/chat`, { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { level: 1, name: CHAT_STRINGS.heading })).toBeVisible()
      await expect(page.getByTestId("chat-readiness-blocked")).toBeVisible()
      await expect(page.getByRole("button", { name: CHAT_STRINGS.composer.send, exact: true })).toBeDisabled()
      await expectCleanState(page, "c6-default-unavailable", { ready: "#chat-heading", telemetry })

      if (testInfo.project.name === "desktop-light") {
        await maybeCaptureScreenshot(page, "01-desktop-light-unavailable.png", true)
      }

      expect(await server.control.gatewayRequests()).toEqual({ count: 0, tasks: [] })
    } finally {
      await server.stop()
    }
  })
})
