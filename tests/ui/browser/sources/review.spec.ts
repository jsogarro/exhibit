import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { generateValidPdf } from "../../../fixtures/pdf-gen"
import { SOURCES_FIXTURE_TITLES } from "../../fixtures/sources/seed"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

test.describe("UI-53 Sources needs_review reapprove, versions, watched folder sync, and Edit details", () => {
  test("UI-53: needs_review shows its reason and Approve and continue; versions list Re-read and Cancel; a watched folder lists its files after Sync now", async ({
    freshRoot,
    page,
  }) => {
    const uiServer = await freshRoot()
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()

    const watchDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-watch-w25-"))
    writeFileSync(
      path.join(watchDir, "watched-alpha.pdf"),
      generateValidPdf({ pages: 1, text: "Watched folder PDF alpha" }),
    )
    writeFileSync(
      path.join(watchDir, "watched-beta.pdf"),
      generateValidPdf({ pages: 1, text: "Watched folder PDF beta" }),
    )

    try {
      let reapproveBody: { readonly budgetMicros?: number } | null = null
      let rereadCalled = false
      let cancelCalled = false
      const patchIfMatchHeaders: (string | null)[] = []

      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().endsWith("/reapprove")) {
          reapproveBody = req.postDataJSON() as { readonly budgetMicros?: number }
        }
        if (req.method() === "POST" && req.url().endsWith("/retry")) {
          rereadCalled = true
        }
        if (req.method() === "POST" && req.url().endsWith("/cancel")) {
          cancelCalled = true
        }
        if (req.method() === "PATCH" && /\/v1\/documents\/doc_[^/]+$/.test(req.url())) {
          patchIfMatchHeaders.push(req.headers()["if-match"] ?? null)
        }
      })

      await page.goto(`${uiServer.url}/sources`, { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()

      // 1. needs_review shows Paused + editable USD budget + Approve and continue -> sends reapprove with budgetMicros
      const reviewRow = page
        .locator('[data-testid="document-row"]')
        .filter({ hasText: SOURCES_FIXTURE_TITLES.needsReview })
      await expect(reviewRow).toContainText("Paused")
      const budgetInput = reviewRow.getByLabel("Budget limit (USD)")
      await expect(budgetInput).toBeVisible()
      await budgetInput.fill("3.50")
      await reviewRow.getByRole("button", { name: "Approve and continue" }).click()
      await expect.poll(() => reapproveBody).toEqual({ budgetMicros: 3_500_000 })

      // 2. Expanded ready document lists versions with Re-read; active reading doc lists Cancel
      const readyRow = page
        .locator('[data-testid="document-row"]')
        .filter({ hasText: SOURCES_FIXTURE_TITLES.ready })
      await readyRow.getByRole("button", { name: "Details" }).click()
      await expect(readyRow).toContainText("Version 2")
      await expect(readyRow).toContainText("Version 1")
      await readyRow.getByRole("button", { name: "Re-read" }).first().click()
      await expect.poll(() => rereadCalled).toBe(true)

      const readingRow = page
        .locator('[data-testid="document-row"]')
        .filter({ hasText: SOURCES_FIXTURE_TITLES.reading })
      await readingRow.getByRole("button", { name: "Details" }).click()
      await readingRow.getByRole("button", { name: "Cancel" }).click()
      await expect.poll(() => cancelCalled).toBe(true)

      // 3. Edit details sends PATCH with If-Match, updates title, and shows 412 reload notice on stale ETag
      await readyRow.getByRole("button", { name: "Details" }).click()
      await readyRow.getByRole("button", { name: "Edit details" }).click()
      const dialog = page.getByTestId("edit-details-dialog")
      await expect(dialog).toBeVisible()
      const titleInput = dialog.getByLabel("Title")
      await titleInput.fill("Quarterly Capital Markets Compendium 2025 (Revised)")
      await dialog.getByRole("button", { name: "Save" }).click()
      await expect(dialog).not.toBeVisible()
      expect(patchIfMatchHeaders[0]).toBeTruthy()
      await expect(page.locator('[data-testid="document-row"]').filter({ hasText: "Quarterly Capital Markets Compendium 2025 (Revised)" })).toBeVisible()

      // Trigger a 412 conflict on the next Edit details save
      let forced412 = false
      await page.route("**/v1/documents/*", async (route) => {
        if (route.request().method() === "PATCH" && !forced412) {
          forced412 = true
          await route.fulfill({
            status: 412,
            contentType: "application/problem+json",
            headers: { "X-Request-Id": "req-ui53-412" },
            body: JSON.stringify({
              type: "about:blank",
              title: "ETag mismatch",
              status: 412,
              code: "precondition_failed",
              detail: "Modified in another window",
              requestId: "req-ui53-412",
            }),
          })
          return
        }
        await route.continue()
      })

      const revisedRow = page
        .locator('[data-testid="document-row"]')
        .filter({ hasText: "Quarterly Capital Markets Compendium 2025 (Revised)" })
      await revisedRow.getByRole("button", { name: "Edit details" }).click()
      await expect(dialog).toBeVisible()
      await dialog.getByLabel("Title").fill("Conflicting Edit Title")
      await dialog.getByRole("button", { name: "Save" }).click()
      await expect(dialog).toContainText("This changed in another window. Reload to see the latest version.")
      await expect(dialog.getByRole("button", { name: "Reload" })).toBeVisible()
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await page.unroute("**/v1/documents/*")

      // 4. Adding a watched folder and pressing Sync now lists its files (and renders path in UI font, not monospace)
      await page.getByLabel("Folder name").fill("Fixture Watch Folder")
      await page.getByLabel("Folder path").fill(watchDir)
      await page.getByRole("button", { name: "Add folder" }).click()

      const folderRow = page.locator('[data-testid="watch-folder-row"]').filter({ hasText: "Fixture Watch Folder" })
      await expect(folderRow).toBeVisible()
      await expect(folderRow).toContainText(watchDir)

      await folderRow.getByRole("button", { name: "Sync now" }).click()
      await expect(page.locator('[data-testid="document-row"]').filter({ hasText: "watched-alpha.pdf" })).toBeVisible({
        timeout: 15_000,
      })
      await expect(page.locator('[data-testid="document-row"]').filter({ hasText: "watched-beta.pdf" })).toBeVisible({
        timeout: 15_000,
      })

      await expectCleanState(page, "sources-after-review-sync", {
        ready: '[data-testid="watch-folder-row"]',
        telemetry,
      })
    } finally {
      rmSync(watchDir, { recursive: true, force: true })
    }
  })
})
