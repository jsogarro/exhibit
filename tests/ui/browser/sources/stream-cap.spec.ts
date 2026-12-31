import { generateValidPdf } from "../../../fixtures/pdf-gen"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

test.describe("Sources 5-connection budget with held upload PUT", () => {
  test("sources: with five streams open and a slow upload PUT held, a crop request and a route navigation complete within 2 s", async ({
    freshRoot,
    page,
  }) => {
    const uiServer = await freshRoot()
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()

    let openSseRequests = 0
    page.on("request", (req) => {
      if (req.url().includes("/v1/jobs/") && req.url().endsWith("/events")) {
        openSseRequests += 1
      }
    })

    await page.goto(`${uiServer.url}/sources`, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()
    // Wait until all 5 SSE streams are established
    await expect.poll(() => openSseRequests).toBeGreaterThanOrEqual(5)

    // Hold the slow upload content PUT with Playwright page.route (B4-04)
    let releasePut!: () => void
    const putHeld = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    let putIntercepted = false

    await page.route("**/v1/uploads/*/content", async (route) => {
      if (route.request().method() === "PUT") {
        putIntercepted = true
        await putHeld
        await route.continue()
        return
      }
      await route.continue()
    })

    const pdf = generateValidPdf({ pages: 1, text: "Slow held upload test pdf" })
    await page.locator('input[type="file"]').setInputFiles({
      name: "slow-held-upload.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(pdf),
    })

    await expect.poll(() => putIntercepted).toBe(true)

    // While 4 streams + 1 held PUT occupy 5 slots, the 6th HTTP/1.1 connection stays free:
    // 1. A crop request completes within 2 s
    const cropStart = Date.now()
    const cropResult = await page.evaluate(async () => {
      const itemsRes = await fetch("/v1/items?limit=1")
      const itemsBody = (await itemsRes.json()) as { readonly data: readonly { readonly id: string }[] }
      const itemId = itemsBody.data[0]?.id ?? "itm_missing"
      const cropRes = await fetch(`/v1/items/${encodeURIComponent(itemId)}/crop?w=320`)
      return { status: cropRes.status }
    })
    const cropElapsedMs = Date.now() - cropStart
    expect([200, 404]).toContain(cropResult.status)
    expect(cropElapsedMs).toBeLessThan(2_000)

    // 2. A route navigation to W23's /settings/appearance completes within 2 s
    const navStart = Date.now()
    await page.goto(`${uiServer.url}/settings/appearance`, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { level: 1, name: "Appearance and keyboard" })).toBeVisible({
      timeout: 2_000,
    })
    const navElapsedMs = Date.now() - navStart
    expect(navElapsedMs).toBeLessThan(2_000)

    releasePut()

    await expectCleanState(page, "sources-post-nav-appearance", {
      ready: "main h1",
      telemetry,
      allowMonospace: true,
    })
  })
})
