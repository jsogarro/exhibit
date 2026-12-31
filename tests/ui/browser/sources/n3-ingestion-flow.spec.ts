import { buildPdf, spanningTablePage, vectorChartPage } from "../../../fixtures/stage2/pdfs"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

test.describe("N3 Sources upload, approval gate, rejection, live tracking, and recovery", () => {
  test("N3: upload above auto-approve shows fixture estimate and survives refresh; Cancel incurs zero model calls; Start releases one job and completes", async ({
    freshRoot,
    page,
  }) => {
    const uiServer = await freshRoot({
      empty: true,
      env: {
        CS_INGEST_AUTO_APPROVE_USD: "0.05",
        CS_INGEST_MAX_USD_PER_DOCUMENT: "20",
      },
    })
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()

    const pdfApprove = buildPdf([vectorChartPage(), spanningTablePage()])
    const pdfReject = buildPdf([vectorChartPage({ names: ["North", "South"] }), spanningTablePage()])

    let observedEstimateText = ""
    page.on("response", (res) => {
      if (res.request().method() === "POST" && res.url().endsWith("/complete") && res.status() === 202) {
        void res.json().then((body: { readonly estimate?: { readonly pages: number; readonly calls: number; readonly costMicrosLow: number; readonly costMicrosHigh: number } }) => {
          const est = body.estimate
          if (!est) return
          const low = `$${(est.costMicrosLow / 1_000_000).toFixed(2)}`
          const high = `$${(est.costMicrosHigh / 1_000_000).toFixed(2)}`
          observedEstimateText = `${String(est.pages)} pages · about ${String(est.calls)} model calls · ${low === high ? low : `${low}–${high}`}`
        }).catch(() => { /* ignore non-json */ })
      }
    })

    await page.goto(`${uiServer.url}/sources`, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()

    // 1. Upload first 2-page PDF above auto-approve threshold -> appears as awaiting_start with exact fixture estimate
    await page.locator('input[type="file"]').setInputFiles({
      name: "n3-approve-brief.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(pdfApprove),
    })

    const approveRow = page.locator('[data-testid="document-row"]').filter({ hasText: "n3-approve-brief.pdf" })
    await expect(approveRow).toContainText("Waiting for your OK", { timeout: 15_000 })
    await expect.poll(() => observedEstimateText).not.toBe("")
    await expect(approveRow).toContainText(observedEstimateText)
    expect((await uiServer.control.gatewayRequests()).count).toBe(0)

    // 2. Waiting state and displayed estimate survive page refresh with zero model calls
    await page.reload({ waitUntil: "domcontentloaded" })
    const rowAfterReload = page.locator('[data-testid="document-row"]').filter({ hasText: "n3-approve-brief.pdf" })
    await expect(rowAfterReload).toContainText("Waiting for your OK", { timeout: 15_000 })
    await expect(rowAfterReload).toContainText(observedEstimateText)
    expect((await uiServer.control.gatewayRequests()).count).toBe(0)

    // 3. Upload a second PDF and reject it via Cancel -> transitions to Not added with zero model calls
    await page.locator('input[type="file"]').setInputFiles({
      name: "n3-reject-brief.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(pdfReject),
    })
    const rejectRow = page.locator('[data-testid="document-row"]').filter({ hasText: "n3-reject-brief.pdf" })
    await expect(rejectRow).toContainText("Waiting for your OK", { timeout: 15_000 })
    await rejectRow.getByRole("button", { name: "Cancel" }).click()
    await expect(rejectRow).toContainText("Not added.", { timeout: 15_000 })
    expect((await uiServer.control.gatewayRequests()).count).toBe(0)

    // 4. Approve the waiting document via Start -> releases exactly 1 ingest.extract_version job and finishes cleanly
    await rowAfterReload.getByRole("button", { name: "Start" }).click()
    await expect(rowAfterReload).toContainText("Ready", { timeout: 30_000 })

    const extractJobs = await page.evaluate(async () => {
      const res = await fetch("/v1/jobs?limit=100")
      const body = (await res.json()) as { readonly data: readonly { readonly type: string }[] }
      return body.data.filter((j) => j.type === "ingest.extract_version")
    })
    expect(extractJobs).toHaveLength(1)

    await expectCleanState(page, "sources-n3-approval-flow", {
      ready: '[data-testid="document-row"]',
      telemetry,
    })
  })
})
