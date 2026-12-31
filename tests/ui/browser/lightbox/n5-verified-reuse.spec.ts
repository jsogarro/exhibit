import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { crc32 } from "node:zlib"

import sharp from "sharp"

import { prepareDataRoot } from "../../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../../core/compose"
import { loadConfig } from "../../../../core/config/load"
import { parsePngTextChunks } from "../../../../core/domain/export/png-text"
import type { Id } from "../../../../core/domain/ids"
import { ensureLocalToken } from "../../../../core/application/local/token"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"
import { startUiServer } from "../../server/start"

interface SeededReuseFixture {
  readonly rootDir: string
  readonly docId: Id<"doc">
  readonly dvV1: Id<"dv">
  readonly dvV2: Id<"dv">
  readonly itemP1: Id<"itm">
  readonly itvP1V1: Id<"itv">
  readonly itvP1V2: Id<"itv">
  readonly itemP2: Id<"itm">
  readonly itvP2V2: Id<"itv">
}

async function solidPng(opts: { readonly rgb: readonly [number, number, number]; readonly width?: number; readonly height?: number }): Promise<Uint8Array> {
  const [r, g, b] = opts.rgb
  return new Uint8Array(
    await sharp({ create: { width: opts.width ?? 320, height: opts.height ?? 200, channels: 3, background: { r, g, b } } })
      .png()
      .toBuffer(),
  )
}

async function seedTwoPageTwoVersionRoot(): Promise<SeededReuseFixture> {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-n5-reuse-"))
  const clock = { now: () => new Date("2026-12-31T05:00:00.000Z") }
  const prepared = await prepareDataRoot(rootDir, { clock })
  ensureLocalToken(rootDir)
  const container = compose(loadConfig({ CS_DATA_ROOT: rootDir }).config, { clock, role: "worker" })
  const wsId = prepared.defaultWorkspaceId
  const userId = prepared.localUserId
  const nowV1 = "2026-12-30T10:00:00.000Z"
  const nowV2 = "2026-12-31T05:00:00.000Z"
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-n5-reuse" }

  try {
    const pdfV1 = new TextEncoder().encode("%PDF-1.4\n% N5 Version 1 PDF\n%%EOF\n")
    const pdfV2 = new TextEncoder().encode("%PDF-1.4\n% N5 Version 2 PDF\n%%EOF\n")
    const cropP1V1 = await solidPng({ rgb: [30, 60, 150] })
    const cropP1V2 = await solidPng({ rgb: [20, 145, 70] })
    const cropP2V2 = await solidPng({ rgb: [185, 45, 45] })
    const pageImgV1 = await solidPng({ rgb: [240, 244, 248], width: 500, height: 700 })
    const pageImgV2 = await solidPng({ rgb: [246, 246, 242], width: 500, height: 700 })

    const lease = await container.leases.acquire("blobs", "seed-n5-reuse:1", 60_000)
    if (!lease) throw new Error("Expected blobs lease")
    const [pdfV1Ref, pdfV2Ref, cropP1V1Ref, cropP1V2Ref, cropP2V2Ref, pageV1Ref, pageV2Ref] = await Promise.all([
      container.blobs.put(scope, lease, pdfV1, { mime: "application/pdf", maxBytes: 1024 * 1024 }),
      container.blobs.put(scope, lease, pdfV2, { mime: "application/pdf", maxBytes: 1024 * 1024 }),
      container.blobs.put(scope, lease, cropP1V1, { mime: "image/png", maxBytes: 1024 * 1024 }),
      container.blobs.put(scope, lease, cropP1V2, { mime: "image/png", maxBytes: 1024 * 1024 }),
      container.blobs.put(scope, lease, cropP2V2, { mime: "image/png", maxBytes: 1024 * 1024 }),
      container.blobs.put(scope, lease, pageImgV1, { mime: "image/png", maxBytes: 1024 * 1024 }),
      container.blobs.put(scope, lease, pageImgV2, { mime: "image/png", maxBytes: 1024 * 1024 }),
    ])
    await container.leases.release("blobs", "seed-n5-reuse:1", lease.epoch)

    const ids = {
      srcId: container.idGen.next("src"),
      pubId: container.idGen.next("pub"),
      serId: container.idGen.next("pser"),
      ednId: container.idGen.next("edn"),
      docId: container.idGen.next("doc"),
      dvV1: container.idGen.next("dv"),
      dvV2: container.idGen.next("dv"),
      itemP1: container.idGen.next("itm"),
      itvP1V1: container.idGen.next("itv"),
      itvP1V2: container.idGen.next("itv"),
      itemP2: container.idGen.next("itm"),
      itvP2V2: container.idGen.next("itv"),
      astV1P1: container.idGen.next("ast"),
      astV2P1: container.idGen.next("ast"),
      astV2P2: container.idGen.next("ast"),
    }

    const writer = (container.catalog as unknown as {
      readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> }
    }).writer

    await writer.write((db) => {
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'n5-reuse', '{}', ?)").run(wsId, ids.srcId, nowV1)
      db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Reserve Board', 'reserve-board')").run(wsId, ids.pubId)
      db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Stability Review', 'stability-review')").run(wsId, ids.serId, ids.pubId)
      db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'Nov 2025', '2025-11', '2025-11-15')").run(wsId, ids.ednId, ids.serId)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'stability-review.pdf', 'Financial Stability Review', ?, ?, ?, ?)").run(
        wsId,
        ids.docId,
        ids.srcId,
        ids.pubId,
        ids.serId,
        ids.ednId,
        nowV1,
      )
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 1, ?, ?, 2, 'superseded', 1, ?, ?)").run(
        wsId,
        ids.dvV1,
        ids.docId,
        pdfV1Ref.sha256,
        pdfV1.byteLength,
        nowV1,
        nowV1,
      )
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 2, ?, ?, 2, 'published', 2, ?, ?)").run(
        wsId,
        ids.dvV2,
        ids.docId,
        pdfV2Ref.sha256,
        pdfV2.byteLength,
        nowV2,
        nowV2,
      )
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(ids.dvV2, wsId, ids.docId)

      db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, width_pt, height_pt, status) values (?, ?, 1, ?, 500, 700, 'ok'), (?, ?, 1, ?, 500, 700, 'ok'), (?, ?, 2, ?, 500, 700, 'ok')").run(
        wsId, ids.dvV1, pageV1Ref.sha256,
        wsId, ids.dvV2, pageV2Ref.sha256,
        wsId, ids.dvV2, pageV2Ref.sha256,
      )
      db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 500, 700, 150, ?), (?, ?, ?, 'page', ?, 'image/png', 1, 500, 700, 150, ?), (?, ?, ?, 'page', ?, 'image/png', 2, 500, 700, 150, ?)").run(
        wsId, ids.astV1P1, ids.dvV1, pageV1Ref.sha256, nowV1,
        wsId, ids.astV2P1, ids.dvV2, pageV2Ref.sha256, nowV2,
        wsId, ids.astV2P2, ids.dvV2, pageV2Ref.sha256, nowV2,
      )

      // Item 1 (Page 1, Chart) with v1 (superseded) and v2 (live)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, ids.itemP1, ids.docId, nowV1)
      db.prepare(
        `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
         values (?, ?, ?, ?, 1, 0, 'chart', 'Credit Growth Edition One', 1, 'v1 credit growth', 0.1, 0.2, 0.7, 0.4, ?, 'credit growth edition one', 'vlm', 'complete', 'all_labelled', 'superseded', ?)`,
      ).run(wsId, ids.itvP1V1, ids.itemP1, ids.dvV1, cropP1V1Ref.sha256, nowV1)
      db.prepare(
        `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
         values (?, ?, ?, ?, 1, 0, 'chart', 'Credit Growth Edition Two', 1, 'v2 credit growth', 0.1, 0.2, 0.7, 0.4, ?, 'credit growth edition two', 'vlm', 'complete', 'all_labelled', 'live', ?)`,
      ).run(wsId, ids.itvP1V2, ids.itemP1, ids.dvV2, cropP1V2Ref.sha256, nowV2)

      // Item 2 (Page 2, Table with cells to verify CSV/TSV stays hidden in MVP UI while /export API works)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, ids.itemP2, ids.docId, nowV2)
      db.prepare(
        `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
         values (?, ?, ?, ?, 2, 0, 'table', 'Liquidity Ratio By Bank', 1, 'p2 liquidity table', 0.15, 0.25, 0.65, 0.35, ?, 'liquidity ratio by bank table', 'vlm', 'complete', 'all_labelled', 'live', ?)`,
      ).run(wsId, ids.itvP2V2, ids.itemP2, ids.dvV2, cropP2V2Ref.sha256, nowV2)
      db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 1, 2, 0, 1, 'vlm')").run(wsId, ids.itvP2V2)
      db.prepare(
        `insert into table_cell (workspace_id, item_version_id, r, c, is_header, text, num, row_path_json, col_path_json, status, source)
         values (?, ?, 0, 0, 0, 'Bank A', null, '["Bank A"]', '["Bank"]', 'labelled', 'vision'),
                (?, ?, 0, 1, 0, '14.5', 14.5, '["Bank A"]', '["Ratio"]', 'labelled', 'vision')`,
      ).run(
        wsId, ids.itvP2V2,
        wsId, ids.itvP2V2,
      )
    })

    const index = container.services.index
    if (!index) throw new Error("index service missing")
    await index.indexKeywordForVersion(scope, ids.dvV2, { vectorPending: false })

    return {
      rootDir,
      docId: ids.docId,
      dvV1: ids.dvV1,
      dvV2: ids.dvV2,
      itemP1: ids.itemP1,
      itvP1V1: ids.itvP1V1,
      itvP1V2: ids.itvP1V2,
      itemP2: ids.itemP2,
      itvP2V2: ids.itvP2V2,
    }
  } finally {
    await container.close()
  }
}

test("lightbox: verifies result -> highlighted source page -> original PDF, compares downloaded crop and citation across two pages and two versions, hides MVP CSV/TSV while preserving APIs, and incurs zero gateway calls", async ({
  page,
  context,
}) => {
  const seeded = await seedTwoPageTwoVersionRoot()
  const server = await startUiServer({
    templateRoot: seeded.rootDir,
    configDir: process.env.EXHIBIT_UI_CONFIG_DIR,
    env: { OPENROUTER_API_KEY: "dummy-key-n5-reuse" },
  })
  const telemetry = await collect(page, server.url)

  try {
    await login(page, server.tokenUrl)
    telemetry.reset()

    // 1. Search -> Result -> Lightbox -> Highlighted source page -> Original PDF (Page 1, v2)
    const box = page.getByRole("combobox").first()
    await box.fill("Credit Growth Edition Two")
    await box.press("Enter")
    const card = page.getByRole("gridcell").first()
    await expect(card).toContainText("Credit Growth Edition Two")
    await card.click()

    const dialog = page.locator("dialog:modal")
    await expect(dialog).toBeVisible()
    await expect(page.locator("[data-zoom-stage] img")).toBeVisible()

    // Switch to highlighted source page ("On page") and verify rendered region-outline geometry
    await page.getByRole("radio", { name: "On page" }).check()
    const sourcePage = page.getByTestId("source-page")
    const outline = page.getByTestId("region-outline")
    await expect(sourcePage).toBeVisible()
    await expect(outline).toBeVisible()
    const pageRect = await sourcePage.boundingBox()
    const outlineRect = await outline.boundingBox()
    expect(pageRect).not.toBeNull()
    expect(outlineRect).not.toBeNull()
    if (pageRect && outlineRect) {
      expect(Math.abs(outlineRect.x - pageRect.x - pageRect.width * 0.1)).toBeLessThanOrEqual(2)
      expect(Math.abs(outlineRect.y - pageRect.y - pageRect.height * 0.2)).toBeLessThanOrEqual(2)
    }

    // Verify Open PDF link points to versioned v2 PDF at #page=1 and returns real v2 PDF bytes
    const pdfLink = dialog.getByRole("link", { name: "Open PDF at p. 1" })
    const expectedV2PdfHref = `/v1/documents/${seeded.docId}/versions/${seeded.dvV2}/pdf#page=1`
    await expect(pdfLink).toHaveAttribute("href", expectedV2PdfHref)
    const pdfBytesText = await page.evaluate(async (href) => {
      const res = await fetch(href.split("#")[0])
      return { status: res.status, mime: res.headers.get("content-type"), text: await res.text() }
    }, expectedV2PdfHref)
    expect(pdfBytesText.status).toBe(200)
    expect(pdfBytesText.mime).toBe("application/pdf")
    expect(pdfBytesText.text).toContain("N5 Version 2 PDF")

    // 2. Clipboard-granted copy on v2 p1 verifies clipboard PNG + citation match /citation?version=itvP1V2
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.getByRole("radio", { name: "Original crop" }).check()
    await dialog.getByRole("button", { name: "Copy image + citation" }).click()
    const expectedV2Cit = await page.evaluate(async (url) => {
      const res = await fetch(url)
      return (await res.json()) as { text: string; fields: { itemVersionId: string; pageNo: number } }
    }, `/v1/items/${seeded.itemP1}/citation?version=${seeded.itvP1V2}`)
    await expect(dialog.getByTestId("toast-card").getByText("Copied image with citation: " + expectedV2Cit.text, { exact: true })).toBeVisible()
    const clip = await page.evaluate(async () => {
      const [entry] = await navigator.clipboard.read()
      return {
        types: entry.types,
        text: await (await entry.getType("text/plain")).text(),
      }
    })
    expect(clip.types).toContain("image/png")
    expect(clip.text).toBe(expectedV2Cit.text)

    // 3. Clipboard-denied fallback downloads and compares PNG + citation across 2 pages and 2 document versions
    await context.clearPermissions()
    await context.grantPermissions([], { origin: new URL(page.url()).origin })

    const targets = [
      { label: "p1-v1", url: `${server.url}/?item=${seeded.itemP1}&version=${seeded.itvP1V1}&v=crop`, itemId: seeded.itemP1, versionId: seeded.itvP1V1, rgb: [30, 60, 150], expectedPdf: `/v1/documents/${seeded.docId}/versions/${seeded.dvV1}/pdf#page=1`, expectedPage: 1 },
      { label: "p1-v2", url: `${server.url}/?item=${seeded.itemP1}&version=${seeded.itvP1V2}&v=crop`, itemId: seeded.itemP1, versionId: seeded.itvP1V2, rgb: [20, 145, 70], expectedPdf: `/v1/documents/${seeded.docId}/versions/${seeded.dvV2}/pdf#page=1`, expectedPage: 1 },
      { label: "p2-v2", url: `${server.url}/?item=${seeded.itemP2}&version=${seeded.itvP2V2}&v=crop`, itemId: seeded.itemP2, versionId: seeded.itvP2V2, rgb: [185, 45, 45], expectedPdf: `/v1/documents/${seeded.docId}/versions/${seeded.dvV2}/pdf#page=2`, expectedPage: 2 },
    ] as const

    const hashes = new Map<string, string>()
    const citations = new Map<string, string>()

    for (const target of targets) {
      await page.goto(target.url, { waitUntil: "domcontentloaded" })
      await expect(dialog).toBeVisible()
      await expect(page.locator("[data-zoom-stage] img")).toBeVisible()
      await expect(dialog.getByRole("link", { name: `Open PDF at p. ${String(target.expectedPage)}` })).toHaveAttribute("href", target.expectedPdf)
      // MVP hides CSV/TSV even on the page-2 table with cells
      await expect(dialog.getByRole("link", { name: /^(CSV|TSV)$/ })).toHaveCount(0)
      await expect(dialog.getByRole("button", { name: /Collect/ })).toHaveCount(0)

      const dlPromise = page.waitForEvent("download")
      await dialog.getByRole("button", { name: "Copy image + citation" }).click()
      const dl = await dlPromise
      const dlPath = await dl.path()
      if (!dlPath) throw new Error("Missing download path")
      const bytes = new Uint8Array(readFileSync(dlPath))
      const pixels = await sharp(Buffer.from(bytes)).raw().toBuffer()
      const chunks = parsePngTextChunks(bytes, (b) => crc32(b))
      const cit = await page.evaluate(async (url) => {
        const res = await fetch(url)
        return (await res.json()) as { text: string; fields: { itemVersionId: string; pageNo: number } }
      }, `/v1/items/${target.itemId}/citation?version=${target.versionId}`)

      expect([...pixels.subarray(0, 3)]).toEqual(target.rgb)
      expect(dl.suggestedFilename()).not.toBe("chart.png")
      expect(dl.suggestedFilename()).toMatch(/\.png$/)
      expect(chunks.find((c) => c.keyword === "Citation")?.text).toBe(cit.text)
      expect(chunks.find((c) => c.keyword === "ItemVersion")?.text).toBe(target.versionId)
      await expect(dialog.getByTestId("toast-card").getByText(cit.text, { exact: false }).first()).toBeVisible()

      hashes.set(target.label, createHash("sha256").update(bytes).digest("hex"))
      citations.set(target.label, cit.text)
    }

    // All three downloaded PNGs and citations (v1 p1, v2 p1, v2 p2) are pairwise distinct
    expect(new Set(hashes.values()).size).toBe(3)
    expect(new Set(citations.values()).size).toBe(3)

    // 4. Public APIs (/export?format=csv, /data, /plotly) remain preserved while UI hides CSV/TSV
    const apiStatuses = await page.evaluate(async (id) => {
      const [csv, data, plotly] = await Promise.all([
        fetch(`/v1/items/${encodeURIComponent(id)}/export?format=csv`),
        fetch(`/v1/items/${encodeURIComponent(id)}/data`),
        fetch(`/v1/items/${encodeURIComponent(id)}/plotly`),
      ])
      return { csv: csv.status, data: data.status, plotly: plotly.status }
    }, seeded.itemP2)
    expect(apiStatuses).toEqual({ csv: 200, data: 200, plotly: 200 })

    await expectCleanState(page, "n5-verified-reuse", { ready: "[data-zoom-stage] img", telemetry })
    expect(await server.control.gatewayRequests()).toEqual({ count: 0, tasks: [] })
  } finally {
    await server.stop()
    rmSync(seeded.rootDir, { recursive: true, force: true })
  }
})
