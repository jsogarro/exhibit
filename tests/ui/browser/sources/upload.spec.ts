import { createHash } from "node:crypto"

import { generateValidPdf } from "../../../fixtures/pdf-gen"
import { buildDuplicateFixturePdf, SOURCES_FIXTURE_TITLES } from "../../fixtures/sources/seed"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

test.describe("UI-51 Sources independent upload, sha256, duplicate, and Start", () => {
  test("UI-51: three dropped files upload independently with estimate, 415 copy and duplicate link; client sha256 equals the server's; above the limit Start begins reading", async ({
    freshRoot,
    page,
  }) => {
    const uiServer = await freshRoot()
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()

    const validPdf = generateValidPdf({ pages: 2, text: "UI-51 fresh valid upload pdf" })
    const expectedValidSha = createHash("sha256").update(validPdf).digest("hex")
    const fakePngAsPdf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
    const dupPdf = buildDuplicateFixturePdf()

    const createBodies: { readonly filename: string; readonly sha256: string }[] = []
    const observed: {
      serverContentSha: string | null
      completeIdemKey: string | null
      completeUploadUrl: string | null
      completeBody: { readonly inboxItemId: string; readonly jobId: string; readonly estimate: { readonly pages: number } } | null
    } = {
      serverContentSha: null,
      completeIdemKey: null,
      completeUploadUrl: null,
      completeBody: null,
    }

    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/v1/uploads")) {
        const body = req.postDataJSON() as { readonly filename?: string; readonly sha256?: string }
        if (body.filename && body.sha256) {
          createBodies.push({ filename: body.filename, sha256: body.sha256 })
        }
      }
    })

    page.on("response", (res) => {
      if (res.request().method() === "PUT" && res.url().includes("/v1/uploads/") && res.status() === 200) {
        void res.json().then((body: { readonly sha256?: string }) => {
          if (body.sha256 === expectedValidSha) observed.serverContentSha = body.sha256
        }).catch(() => { /* ignore non-json */ })
      }
      if (res.request().method() === "POST" && res.url().endsWith("/complete") && res.status() === 202) {
        observed.completeIdemKey = res.request().headers()["idempotency-key"] ?? null
        observed.completeUploadUrl = res.url()
        void res.json().then((body: { readonly inboxItemId: string; readonly jobId: string; readonly estimate: { readonly pages: number } }) => {
          observed.completeBody = body
        }).catch(() => { /* ignore non-json */ })
      }
    })

    await page.goto(`${uiServer.url}/sources`, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()
    await expectCleanState(page, "sources-dropzone", {
      ready: '[data-testid="sources-dropzone"]',
      telemetry,
    })

    // Upload three files together: non-PDF first (so a stop-on-first-failure bug blocks the valid PDF!), valid PDF, duplicate PDF
    const fileInput = page.locator('input[type="file"]')
    await fileInput.setInputFiles([
      { name: "renamed-image.pdf", mimeType: "application/pdf", buffer: fakePngAsPdf },
      { name: "fresh-valid-report.pdf", mimeType: "application/pdf", buffer: Buffer.from(validPdf) },
      { name: "duplicate-compendium.pdf", mimeType: "application/pdf", buffer: Buffer.from(dupPdf) },
    ])

    // 1. Non-PDF shows 415 not_pdf copy ("renamed-image.pdf isn't a PDF.")
    const badRow = page.locator('[data-testid="upload-row"]').filter({ hasText: "renamed-image.pdf" })
    await expect(badRow).toContainText("renamed-image.pdf isn't a PDF.")

    // 2. Valid PDF completes independently with its estimate from complete response
    const validRow = page.locator('[data-testid="upload-row"]').filter({ hasText: "fresh-valid-report.pdf" })
    await expect(validRow).toContainText("2 pages")
    await expect(validRow).toContainText("model calls")

    // 3. Duplicate PDF shows neutral "Already in your library" with a link to the existing document
    const dupRow = page.locator('[data-testid="upload-row"]').filter({ hasText: "duplicate-compendium.pdf" })
    await expect(dupRow).toContainText("Already in your library")
    const dupLink = dupRow.getByRole("link", { name: "Open the existing document" })
    await expect(dupLink).toBeVisible()
    const dupHref = await dupLink.getAttribute("href")
    expect(dupHref).toMatch(/doc=doc_/)

    // 4. Client crypto.subtle sha256 equals the server's sha256
    const validCreate = createBodies.find((b) => b.filename === "fresh-valid-report.pdf")
    expect(validCreate?.sha256).toBe(expectedValidSha)
    await expect.poll(() => observed.serverContentSha).toBe(expectedValidSha)
    expect(observed.completeBody).not.toBeNull()

    // 5. Replaying complete with the same Idempotency-Key returns the same inboxItemId/jobId
    expect(observed.completeIdemKey).toBeTruthy()
    expect(observed.completeUploadUrl).toBeTruthy()
    const replay = await page.evaluate(
      async ({ url, key }) => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": key },
          body: JSON.stringify({}),
        })
        return {
          status: res.status,
          replayed: res.headers.get("Idempotent-Replayed"),
          body: (await res.json()) as { readonly inboxItemId: string; readonly jobId: string },
        }
      },
      { url: observed.completeUploadUrl ?? "", key: observed.completeIdemKey ?? "" },
    )
    expect(replay.status).toBe(202)
    expect(replay.replayed).toBe("true")
    expect(replay.body.inboxItemId).toBe(observed.completeBody?.inboxItemId)
    expect(replay.body.jobId).toBe(observed.completeBody?.jobId)

    await expectCleanState(page, "sources-upload-errors", {
      ready: '[data-testid="upload-list"]',
      telemetry,
    })

    // 6. Document above the auto-approve limit shows "Waiting for your OK" and Start begins reading
    const awaitingRow = page
      .locator('[data-testid="document-row"]')
      .filter({ hasText: SOURCES_FIXTURE_TITLES.awaitingStart })
    await expect(awaitingRow).toContainText("Waiting for your OK")
    await expect(awaitingRow).toContainText("183 pages")

    let startCalled = false
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/start")) startCalled = true
    })

    await awaitingRow.getByRole("button", { name: "Start" }).click()
    await expect.poll(() => startCalled).toBe(true)
    await expect(awaitingRow).not.toContainText("Waiting for your OK")
  })
})
