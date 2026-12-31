import type { Page } from "@playwright/test"

import { buildPdf, spanningTablePage, vectorChartPage } from "../../../fixtures/stage2/pdfs"
import { SHELL_STRINGS } from "../../../../ui/strings/shell"
import { SOURCES_FIXTURE_TITLES } from "../../fixtures/sources/seed"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

interface CapturedBaseline {
  readonly docId: string
  readonly itemId: string
  readonly itemVersionId: string
  readonly versions: unknown
  readonly source: { readonly cropUrl: string; readonly pageUrl: string | null; readonly pdfUrl: string; readonly itemVersionId: string; readonly documentVersionId: string; readonly pageNo: number }
  readonly citation: unknown
  readonly cropB64: string
  readonly pageB64: string | null
  readonly pdfB64: string
}

async function openLibraryViaNav(page: Page, projectName: string): Promise<void> {
  if (projectName === "narrow") {
    await page.getByRole("button", { name: SHELL_STRINGS.nav.menuLabel }).click()
    await page.getByRole("menu", { name: SHELL_STRINGS.nav.menuLabel }).getByRole("menuitem", { name: SHELL_STRINGS.nav.library }).click()
  } else {
    await page.getByRole("navigation", { name: SHELL_STRINGS.nav.label }).getByRole("link", { name: SHELL_STRINGS.nav.library }).click()
  }
  await expect(page.getByRole("heading", { level: 1, name: "Library" })).toBeVisible()
}

async function uploadAndWaitReady(page: Page, filename: string, pdfBytes: Uint8Array): Promise<void> {
  await page.locator('input[type="file"]').setInputFiles({
    name: filename,
    mimeType: "application/pdf",
    buffer: Buffer.from(pdfBytes),
  })
  const row = page.locator('[data-testid="document-row"]').filter({ hasText: filename })
  await expect(row).toBeVisible({ timeout: 30_000 })
  await expect
    .poll(
      async () =>
        page.evaluate(async (name) => {
          const res = await fetch("/v1/library")
          const body = (await res.json()) as {
            data: { locator: string; title: string | null; publishedVersionId: string | null; displayState: string }[]
          }
          const match = body.data.find((d) => d.locator.includes(name) || d.title === name)
          return match?.publishedVersionId !== null && match?.displayState === "ready"
        }, filename),
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function fetchBinaryBase64(page: Page, url: string): Promise<string> {
  return page.evaluate(async (target) => {
    const res = await fetch(target, { cache: "no-store", headers: { "Cache-Control": "no-cache" } })
    if (res.status !== 200) throw new Error(`Expected 200 for ${target}, got ${String(res.status)}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    let binary = ""
    for (const b of bytes) binary += String.fromCharCode(b)
    return btoa(binary)
  }, url)
}

async function captureDocumentBaseline(page: Page, docId: string): Promise<CapturedBaseline> {
  const meta = await page.evaluate(async (id) => {
    const [verRes, itemsRes] = await Promise.all([
      fetch(`/v1/documents/${encodeURIComponent(id)}/versions`),
      fetch(`/v1/items?documentId=${encodeURIComponent(id)}`),
    ])
    const versions = (await verRes.json()) as unknown
    const itemsBody = (await itemsRes.json()) as { data: { itemId: string; itemVersionId: string }[] }
    const first = itemsBody.data[0]
    if (!first) throw new Error("Expected at least one published item")
    const [srcRes, citRes] = await Promise.all([
      fetch(`/v1/items/${encodeURIComponent(first.itemId)}/source`),
      fetch(`/v1/items/${encodeURIComponent(first.itemId)}/citation`),
    ])
    return {
      itemId: first.itemId,
      itemVersionId: first.itemVersionId,
      versions,
      source: (await srcRes.json()) as CapturedBaseline["source"],
      citation: (await citRes.json()) as unknown,
    }
  }, docId)

  const cropB64 = await fetchBinaryBase64(page, meta.source.cropUrl)
  const pageB64 = meta.source.pageUrl ? await fetchBinaryBase64(page, meta.source.pageUrl) : null
  const pdfB64 = await fetchBinaryBase64(page, meta.source.pdfUrl)
  return { docId, ...meta, cropB64, pageB64, pdfB64 }
}

async function assertUncachedLinksDenied(page: Page, baseline: CapturedBaseline): Promise<void> {
  const links = [
    baseline.source.cropUrl,
    `${baseline.source.cropUrl}?download=true`,
    `/v1/items/${baseline.itemId}/export?format=csv`,
    baseline.source.pdfUrl,
    ...(baseline.source.pageUrl ? [baseline.source.pageUrl] : []),
  ]
  const results = await page.evaluate(async (urls) => {
    const signatures = [
      [0x25, 0x50, 0x44, 0x46, 0x2d],
      [0x89, 0x50, 0x4e, 0x47],
    ]
    const out: { url: string; status: number; contentType: string; hasBinaryMagic: boolean }[] = []
    for (const url of urls) {
      const res = await fetch(url, { cache: "no-store", headers: { "Cache-Control": "no-cache", Pragma: "no-cache" } })
      const bytes = new Uint8Array(await res.arrayBuffer())
      const hasBinaryMagic = signatures.some((sig) => {
        for (let i = 0; i <= bytes.length - sig.length; i += 1) {
          if (sig.every((b, j) => bytes[i + j] === b)) return true
        }
        return false
      })
      out.push({
        url,
        status: res.status,
        contentType: res.headers.get("content-type") ?? "",
        hasBinaryMagic,
      })
    }
    return out
  }, links)

  for (const r of results) {
    expect(r.status, `trashed ${r.url}`).toBe(404)
    expect(r.contentType, `trashed content-type ${r.url}`).toContain("application/problem+json")
    expect(r.hasBinaryMagic, `trashed body must not contain binary content ${r.url}`).toBe(false)
  }
}

async function countJobsByPredicate(page: Page, prefix: string): Promise<number> {
  return page.evaluate(async (pfx) => {
    const res = await fetch("/v1/jobs?limit=100")
    const body = (await res.json()) as { data: { type: string }[] }
    return body.data.filter((j) => j.type.startsWith(pfx)).length
  }, prefix)
}

async function verifyRestoredIdentity(page: Page, baseline: CapturedBaseline, beforeIngestCount: number): Promise<void> {
  await expect
    .poll(async () =>
      page.evaluate(async (docId) => {
        const res = await fetch("/v1/search?q=Synthetic+Output+Growth&mode=keyword")
        const body = (await res.json()) as { data: { documentId: string; itemVersionId: string }[] }
        return body.data.filter((h) => h.documentId === docId).map((h) => h.itemVersionId)
      }, baseline.docId),
    )
    .toContain(baseline.itemVersionId)

  const after = await captureDocumentBaseline(page, baseline.docId)
  expect(after.versions).toEqual(baseline.versions)
  expect(after.source).toEqual(baseline.source)
  expect(after.citation).toEqual(baseline.citation)
  expect(after.cropB64).toBe(baseline.cropB64)
  expect(after.pageB64).toBe(baseline.pageB64)
  expect(after.pdfB64).toBe(baseline.pdfB64)
  expect(await countJobsByPredicate(page, "ingest.")).toBe(beforeIngestCount)
  expect(await countJobsByPredicate(page, "deletion.purge")).toBe(0)
}

test.describe("N4 Library, Trash restore, uncached denial, and expired 409", () => {
  test("N4: library counts, scoped results, edit details, trash without purge, uncached denial, reload persistence, restore exact identity and expired 409 with fake clock", async ({
    freshRoot,
    page,
  }, testInfo) => {
    const uiServer = await freshRoot({
      empty: true,
      env: { CS_INGEST_AUTO_APPROVE_USD: "20", CS_INGEST_MAX_USD_PER_DOCUMENT: "20" },
    })
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()

    const purgeRequests: string[] = []
    page.on("request", (req) => {
      if (req.url().includes("purge=true")) purgeRequests.push(req.url())
    })

    // 1. Ingest two real synthetic PDFs via /sources
    await page.goto(`${uiServer.url}/sources`, { waitUntil: "domcontentloaded" })
    await uploadAndWaitReady(page, "n4-growth-brief.pdf", buildPdf([vectorChartPage(), spanningTablePage()]))
    await uploadAndWaitReady(page, "n4-secondary-brief.pdf", buildPdf([vectorChartPage({ names: ["East", "West"] }), spanningTablePage()]))

    // 2. Navigate to /library via TopBar link -> verify counts and clean state
    await openLibraryViaNav(page, testInfo.project.name)
    await expect(page.getByTestId("library-counts")).toContainText("2 active documents")
    await expect(page.getByTestId("library-counts")).toContainText("0 in trash")
    await expect(page.getByRole("button", { name: /purge|delete permanently/i })).toHaveCount(0)

    const primaryRow = page.getByTestId("library-document-row").filter({ hasText: "n4-growth-brief.pdf" })
    await expect(primaryRow).toBeVisible()
    const targetDocId = (await primaryRow.getAttribute("data-doc-id")) ?? ""
    expect(targetDocId).not.toBe("")
    await expectCleanState(page, "library-active", { ready: '[data-testid="library-document-row"]', telemetry })

    // 3. Scoped results link opens /?doc=<id> showing only this document's items
    await primaryRow.getByRole("link", { name: "View results" }).click()
    await expect(page).toHaveURL(new RegExp(`\\?doc=${targetDocId}`))
    await expect(page.getByRole("gridcell").first()).toBeVisible({ timeout: 15_000 })
    await page.goto(`${uiServer.url}/library`, { waitUntil: "domcontentloaded" })

    // 4. Edit metadata -> persists on Library row
    const editableRow = page.getByTestId("library-document-row").filter({ hasText: "n4-growth-brief.pdf" })
    await editableRow.getByRole("button", { name: "Edit details" }).click()
    const dialog = page.getByTestId("edit-details-dialog")
    await expect(dialog).toBeVisible()
    await dialog.getByLabel("Title").fill("Quarterly Growth Compendium")
    await dialog.getByRole("button", { name: "Save" }).click()
    await expect(dialog).not.toBeVisible()
    const renamedRow = page.getByTestId("library-document-row").filter({ hasText: "Quarterly Growth Compendium" })
    await expect(renamedRow).toBeVisible()

    // 5. Capture exact baseline and move to trash (never purge)
    const baseline = await captureDocumentBaseline(page, targetDocId)
    const ingestJobsBeforeTrash = await countJobsByPredicate(page, "ingest.")
    await renamedRow.getByRole("button", { name: "Move to trash" }).click()
    await expect(page.getByTestId("library-counts")).toContainText("1 active document")
    await expect(page.getByTestId("library-counts")).toContainText("1 in trash")
    expect(purgeRequests).toEqual([])

    // 6. Fresh search omits trashed doc and uncached asset/page/PDF links return 404 with no content
    const trashedHits = await page.evaluate(async (docId) => {
      const res = await fetch("/v1/search?q=Synthetic+Output+Growth&mode=keyword")
      const body = (await res.json()) as { data: { documentId: string }[] }
      return body.data.filter((h) => h.documentId === docId)
    }, targetDocId)
    expect(trashedHits).toEqual([])
    await assertUncachedLinksDenied(page, baseline)

    // 7. Trash tab persists across reload, Restore returns exact identity, Back returns to active list
    await page.getByRole("tab", { name: /Trash \(1\)/ }).click()
    await expect(page.getByTestId("trash-document-row").filter({ hasText: "Quarterly Growth Compendium" })).toBeVisible()
    await expect(page.getByRole("button", { name: /purge|delete permanently/i })).toHaveCount(0)
    await expectCleanState(page, "library-trash", { ready: '[data-testid="trash-document-row"]', telemetry })

    await page.reload({ waitUntil: "domcontentloaded" })
    const trashedRowAfterReload = page.getByTestId("trash-document-row").filter({ hasText: "Quarterly Growth Compendium" })
    await expect(trashedRowAfterReload).toBeVisible()

    await trashedRowAfterReload.getByRole("button", { name: "Restore" }).click()
    await expect(page.getByTestId("library-counts")).toContainText("2 active documents")
    await expect(page.getByTestId("library-counts")).toContainText("0 in trash")
    await page.getByRole("button", { name: "Back to active library" }).click()
    await expect(page.getByTestId("library-document-row").filter({ hasText: "Quarterly Growth Compendium" })).toBeVisible()

    await verifyRestoredIdentity(page, baseline, ingestJobsBeforeTrash)

    // 8. Expired window with fake clock (purge scheduler disabled) -> HTTP 409, visible explanation, unchanged trash, 0 purge jobs
    await page.getByTestId("library-document-row").filter({ hasText: "Quarterly Growth Compendium" }).getByRole("button", { name: "Move to trash" }).click()
    await expect(page.getByTestId("library-counts")).toContainText("1 in trash")
    const trashRecordBefore = await page.evaluate(async () => (await fetch("/v1/library?trash=true")).json())

    await uiServer.control.advanceClock(31 * 86_400_000)
    await page.getByRole("tab", { name: /Trash \(1\)/ }).click()
    const expiredRow = page.getByTestId("trash-document-row").filter({ hasText: "Quarterly Growth Compendium" })
    const restore409Promise = page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith(`${targetDocId}:restore`),
    )
    await expiredRow.getByRole("button", { name: "Restore" }).click()
    const restore409 = await restore409Promise
    expect(restore409.status()).toBe(409)

    const errorBanner = page.getByTestId("trash-restore-error")
    await expect(errorBanner).toBeVisible()
    await expect(errorBanner).toContainText(/Trash window has expired/i)
    await expect(expiredRow).toBeVisible()

    const trashRecordAfter = await page.evaluate(async () => (await fetch("/v1/library?trash=true")).json())
    expect(trashRecordAfter).toEqual(trashRecordBefore)
    expect(await countJobsByPredicate(page, "deletion.purge")).toBe(0)
    expect(purgeRequests).toEqual([])
    await expectCleanState(page, "library-trash-expired-409", { ready: '[data-testid="trash-restore-error"]', telemetry })
  })

  test("N4: library exposes existing processing actions for needs_review, Re-read and Cancel", async ({
    freshRoot,
    page,
  }) => {
    const uiServer = await freshRoot({ seeds: ["sources"] })
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()

    let reapproveBudget: number | null = null
    let rereadCalled = false
    let cancelCalled = false
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().endsWith("/reapprove")) {
        reapproveBudget = (req.postDataJSON() as { readonly budgetMicros?: number }).budgetMicros ?? null
      }
      if (req.method() === "POST" && req.url().endsWith("/retry")) rereadCalled = true
      if (req.method() === "POST" && req.url().endsWith("/cancel")) cancelCalled = true
    })

    await page.goto(`${uiServer.url}/library`, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { level: 1, name: "Library" })).toBeVisible()

    const reviewRow = page.getByTestId("library-document-row").filter({ hasText: SOURCES_FIXTURE_TITLES.needsReview })
    await expect(reviewRow).toContainText("Paused")
    await reviewRow.getByLabel("Budget limit (USD)").fill("3.25")
    await reviewRow.getByRole("button", { name: "Approve and continue" }).click()
    await expect.poll(() => reapproveBudget).toBe(3_250_000)

    const readyRow = page.getByTestId("library-document-row").filter({ hasText: SOURCES_FIXTURE_TITLES.ready })
    await readyRow.getByRole("button", { name: "Details", exact: true }).click()
    await expect(readyRow).toContainText("Version 2")
    await readyRow.getByRole("button", { name: "Re-read" }).first().click()
    await expect.poll(() => rereadCalled).toBe(true)
    await expect(readyRow).toContainText("Ready")

    const awaitingRow = page.getByTestId("library-document-row").filter({ hasText: SOURCES_FIXTURE_TITLES.awaitingStart })
    await awaitingRow.getByRole("button", { name: "Details", exact: true }).click()
    await expect(awaitingRow.getByRole("button", { name: "Re-read" })).toHaveCount(0)

    const rejectedRow = page.getByTestId("library-document-row").filter({ hasText: SOURCES_FIXTURE_TITLES.rejected })
    await rejectedRow.getByRole("button", { name: "Details", exact: true }).click()
    await expect(rejectedRow.getByRole("button", { name: "Re-read" })).toHaveCount(0)

    const readingRow = page.getByTestId("library-document-row").filter({ hasText: SOURCES_FIXTURE_TITLES.reading })
    await readingRow.getByRole("button", { name: "Details", exact: true }).click()
    await readingRow.getByRole("button", { name: "Cancel" }).click()
    await expect.poll(() => cancelCalled).toBe(true)

    await expectCleanState(page, "library-processing-actions", {
      ready: '[data-testid="library-document-row"]',
      telemetry,
    })
  })
})
