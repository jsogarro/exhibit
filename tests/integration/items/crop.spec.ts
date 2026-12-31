import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { crc32 } from "node:zlib"

import sharp from "sharp"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { parsePngTextChunks } from "../../../core/domain/export/png-text"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

async function seedCropFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-crop-cit-"))
  dirs.push(dir)
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  const idGen = createNodeIdGen(clock)
  const prepared = await prepareDataRoot(dir, { clock })
  const config = loadConfig({ CS_DATA_ROOT: dir }).config
  const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
  const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

  const wsId = prepared.defaultWorkspaceId
  const userId = prepared.localUserId
  const nowIso = clock.now().toISOString()
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-crop" }

  const pngBytes = new Uint8Array(
    await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 30, g: 60, b: 90 } } })
      .png()
      .toBuffer(),
  )
  const pdfBytes = new TextEncoder().encode("%PDF-1.4\ncrop\n%%EOF")

  const lease = await container.leases.acquire("blobs", "seed:crop", 60_000)
  if (!lease) throw new Error("expected blobs lease")
  const pdfRef = await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
  const cropRef = await container.blobs.put(scope, lease, pngBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
  await container.leases.release("blobs", "seed:crop", lease.epoch)

  const srcId = idGen.next("src")
  const pubId = idGen.next("pub")
  const pserId = idGen.next("pser")
  const ednId = idGen.next("edn")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const itemId = idGen.next("itm")
  const itvId = idGen.next("itv")

  await store.writer.write((db) => {
    db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Federal Reserve', 'federal-reserve')").run(wsId, pubId)
    db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'FSR', 'fsr')").run(wsId, pserId, pubId)
    db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'Nov 2025', '2025-11-01', '2025-11-15')").run(wsId, ednId, pserId)
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'fsr-nov.pdf', 'Financial Stability Report', ?, ?, ?, ?)").run(wsId, docId, srcId, pubId, pserId, ednId, nowIso)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 4, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, pdfBytes.byteLength, nowIso, nowIso)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 4, ?, 'ok')").run(wsId, dvId, cropRef.sha256)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, nowIso)
    db.prepare(
      `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
       values (?, ?, ?, ?, 4, 0, 'chart', 'Corporate Debt Ratio', 1, 'sum', ?, 'corp debt', 'vlm', 'complete', 'mixed', 'live', ?)`,
    ).run(wsId, itvId, itemId, dvId, cropRef.sha256, nowIso)
  })

  const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
  const crop = (query: string) => dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itemId}/crop${query}`, {
    headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
  }))
  return { store, container, itemId, itvId, crop, dir, scope, idGen, dvId, docId }
}

describe("items/crop", () => {
  it("serves the requested table when two crops share a page and cached width", async () => {
    const { store, container, crop, scope, idGen, dvId, docId } = await seedCropFixture()
    try {
      const other = await sharp({ create: { width: 320, height: 200, channels: 3, background: "orange" } }).png().toBuffer()
      const lease = await container.leases.acquire("blobs", "seed:other", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const ref = await container.blobs.put(scope, lease, other, { mime: "image/png", maxBytes: 100_000 })
      await container.leases.release("blobs", "seed:other", lease.epoch)
      const otherItem = idGen.next("itm")
      const ws = scope.workspaceId
      await store.writer.write((db) => {
        db.prepare("insert into item (workspace_id,id,document_id,kind,created_at) values (?,?,?,'table',CURRENT_TIMESTAMP)").run(ws, otherItem, docId)
        db.prepare(`insert into item_version (workspace_id,id,item_id,document_version_id,page_no,ordinal,kind,title,title_printed,summary,crop_sha256,search_text,extraction_method,status,created_at)
          values (?,?,?,?,4,1,'table','Other',1,'',?,'','fixture','live',CURRENT_TIMESTAMP)`).run(ws, idGen.next("itv"), otherItem, dvId, ref.sha256)
        db.prepare(`insert into asset (workspace_id,id,document_version_id,kind,sha256,mime,page_no,width,height,created_at)
          values (?,?,?,'crop_variant',?,'image/png',4,320,200,CURRENT_TIMESTAMP)`).run(ws, idGen.next("ast"), dvId, ref.sha256)
      })
      const res = await crop("?w=320")
      expect(res.status).toBe(200)
      const pixels = await sharp(Buffer.from(await res.arrayBuffer())).raw().toBuffer()
      expect([...pixels.subarray(0, 3)]).toEqual([30, 60, 90])
    } finally {
      await container.close()
      store.close()
    }
  })

  it("serves a resized crop whose title contains typographic dashes", async () => {
    const { store, container, itemId, crop } = await seedCropFixture()
    try {
      await store.writer.write((db) => {
        db.prepare("update item_version set title = ? where item_id = ?").run("Capital – FX—impacts", itemId)
      })
      const res = await crop("?w=320")
      expect(res.status).toBe(200)
      expect(await sharp(Buffer.from(await res.arrayBuffer())).metadata()).toMatchObject({ format: "png", width: 320 })
    } finally {
      await container.close()
      store.close()
    }
  })

  it("returns not_found when the crop cannot be decoded or its file is missing", async () => {
    const { store, container, itemId, crop, dir } = await seedCropFixture()
    try {
      await store.writer.write((db) => {
        db.prepare("update item_version set crop_sha256 = (select pdf_sha256 from document_version) where item_id = ?").run(itemId)
      })
      for (const query of ["?w=320", "?download=true"]) {
        const res = await crop(query)
        expect.soft(res.status).toBe(404)
        expect.soft(await res.json()).toMatchObject({ code: "not_found" })
      }
      const blob = store.writer.readOnly((db) =>
        db.prepare("select storage_key from blob where sha256 = (select pdf_sha256 from document_version)").get() as { storage_key: string })
      rmSync(path.join(dir, blob.storage_key))
      const missing = await crop("")
      expect(missing.status).toBe(404)
      expect(await missing.json()).toMatchObject({ code: "not_found" })
    } finally {
      await container.close()
      store.close()
    }
  })

  it("AC-79: /crop?download=true and PNG export with view=crop return a file whose name and embedded text chunk hold the citation", async () => {
    const { store, container, itemId } = await seedCropFixture()
    try {
      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const urls = [
        `http://127.0.0.1:3000/v1/items/${itemId}/crop?download=true`,
        `http://127.0.0.1:3000/v1/items/${itemId}/export?format=png&view=crop`,
      ]

      for (const url of urls) {
        const res = await dispatch(new Request(url, { headers: hdrs }))
        expect(res.status, url).toBe(200)
        expect(res.headers.get("content-type")).toBe("image/png")

        const disp = res.headers.get("content-disposition") ?? ""
        expect(disp).toContain("attachment")
        expect(disp).toContain("Financial-Stability-Report")
        expect(disp).toContain("Federal-Reserve")
        expect(disp).toContain("2025-11-15")
        expect(disp).toContain("p4")
        expect(disp).toContain("Corporate-Debt-Ratio")

        const bytes = new Uint8Array(await res.arrayBuffer())
        const chunks = parsePngTextChunks(bytes, (b) => crc32(b))
        const citChunk = chunks.find((c) => c.keyword === "Citation")
        expect(citChunk).toBeDefined()
        expect(citChunk?.crcValid).toBe(true)
        expect(citChunk?.text).toContain("Financial Stability Report")
        expect(citChunk?.text).toContain("Federal Reserve")
        expect(citChunk?.text).toContain("2025-11-15")
        expect(citChunk?.text).toContain("p. 4")
        expect(citChunk?.text).toContain("Corporate Debt Ratio")
      }
    } finally {
      await container.close()
      store.close()
    }
  })

  it("AC-79: /citation returns the same citation as text and structured fields", async () => {
    const { store, container, itemId, itvId } = await seedCropFixture()
    try {
      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const citRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${itemId}/citation`, { headers: hdrs }),
      )
      expect(citRes.status).toBe(200)
      const citBody = (await citRes.json()) as {
        text: string
        fields: {
          documentTitle: string
          publisher: string | null
          editionDate: string | null
          pageNo: number
          itemTitle: string
          itemId: string
          itemVersionId: string
          itemUrl: string
        }
      }

      expect(citBody.fields).toMatchObject({
        documentTitle: "Financial Stability Report",
        publisher: "Federal Reserve",
        editionDate: "2025-11-15",
        pageNo: 4,
        itemTitle: "Corporate Debt Ratio",
        itemId,
        itemVersionId: itvId,
        itemUrl: `/v1/items/${itemId}`,
      })

      const cropRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${itemId}/crop?download=true`, { headers: hdrs }),
      )
      const chunks = parsePngTextChunks(new Uint8Array(await cropRes.arrayBuffer()), (b) => crc32(b))
      const citChunk = chunks.find((c) => c.keyword === "Citation")
      expect(citChunk?.text).toBe(citBody.text)
    } finally {
      await container.close()
      store.close()
    }
  })

  it("returns version-matched crop pixels, PNG citation metadata, and source PDF links across two document versions and two distinct pages", async () => {
    const { store, container, itemId, itvId: itvV1, scope, idGen, dvId: dvV1, docId } = await seedCropFixture()
    try {
      const ws = scope.workspaceId
      const nowIso = "2026-12-24T13:00:00.000Z"
      const v2Png = new Uint8Array(
        await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 20, g: 140, b: 60 } } })
          .png()
          .toBuffer(),
      )
      const p2Png = new Uint8Array(
        await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 180, g: 40, b: 40 } } })
          .png()
          .toBuffer(),
      )
      const v2Pdf = new TextEncoder().encode("%PDF-1.4\nversion-two-pdf\n%%EOF")

      const lease = await container.leases.acquire("blobs", "seed:v2-crop", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const v2PdfRef = await container.blobs.put(scope, lease, v2Pdf, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const v2CropRef = await container.blobs.put(scope, lease, v2Png, { mime: "image/png", maxBytes: 1024 * 1024 })
      const p2CropRef = await container.blobs.put(scope, lease, p2Png, { mime: "image/png", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:v2-crop", lease.epoch)

      const dvV2 = idGen.next("dv")
      const itvV2 = idGen.next("itv")
      const itemP2 = idGen.next("itm")
      const itvP2 = idGen.next("itv")

      await store.writer.write((db) => {
        db.prepare("update document_version set state = 'superseded' where workspace_id = ? and id = ?").run(ws, dvV1)
        db.prepare(
          "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 2, ?, ?, 6, 'published', ?, ?)",
        ).run(ws, dvV2, docId, v2PdfRef.sha256, v2Pdf.byteLength, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvV2, ws, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 4, ?, 'ok'), (?, ?, 6, ?, 'ok')").run(
          ws,
          dvV2,
          v2CropRef.sha256,
          ws,
          dvV2,
          p2CropRef.sha256,
        )
        // Supersede v1 on itemId and publish v2 live with distinct title & green crop
        db.prepare("update item_version set status = 'superseded' where workspace_id = ? and id = ?").run(ws, itvV1)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 4, 0, 'chart', 'Corporate Debt Ratio Revised', 1, 'v2', ?, 'corp debt v2', 'vlm', 'complete', 'mixed', 'live', ?)`,
        ).run(ws, itvV2, itemId, dvV2, v2CropRef.sha256, nowIso)
        // Second distinct page item (page 6, red crop)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(ws, itemP2, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 6, 0, 'table', 'Bank Liquidity Buffer', 1, 'p6', ?, 'bank liquidity', 'vlm', 'complete', 'all_labelled', 'live', ?)`,
        ).run(ws, itvP2, itemP2, dvV2, p2CropRef.sha256, nowIso)
      })

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const cases = [
        { id: itemId, version: itvV1, expectedRgb: [30, 60, 90], expectedPage: 4, expectedDv: dvV1, expectedTitle: "Corporate Debt Ratio", expectedPdfSnippet: "crop" },
        { id: itemId, version: itvV2, expectedRgb: [20, 140, 60], expectedPage: 4, expectedDv: dvV2, expectedTitle: "Corporate Debt Ratio Revised", expectedPdfSnippet: "version-two-pdf" },
        { id: itemP2, version: itvP2, expectedRgb: [180, 40, 40], expectedPage: 6, expectedDv: dvV2, expectedTitle: "Bank Liquidity Buffer", expectedPdfSnippet: "version-two-pdf" },
      ] as const

      for (const c of cases) {
        const [pngRes, citRes, srcRes] = await Promise.all([
          dispatch(new Request(`http://127.0.0.1:3000/v1/items/${c.id}/export?format=png&view=crop&version=${c.version}`, { headers: hdrs })),
          dispatch(new Request(`http://127.0.0.1:3000/v1/items/${c.id}/citation?version=${c.version}`, { headers: hdrs })),
          dispatch(new Request(`http://127.0.0.1:3000/v1/items/${c.id}/source?version=${c.version}`, { headers: hdrs })),
        ])
        expect(pngRes.status).toBe(200)
        expect(citRes.status).toBe(200)
        expect(srcRes.status).toBe(200)

        const cit = (await citRes.json()) as { text: string; fields: { itemVersionId: string; pageNo: number; itemTitle: string } }
        const src = (await srcRes.json()) as { itemVersionId: string; documentVersionId: string; pageNo: number; pdfUrl: string }
        const bytes = new Uint8Array(await pngRes.arrayBuffer())
        const pixels = await sharp(Buffer.from(bytes)).raw().toBuffer()
        const chunks = parsePngTextChunks(bytes, (b) => crc32(b))

        expect([...pixels.subarray(0, 3)]).toEqual(c.expectedRgb)
        expect(cit.fields.itemVersionId).toBe(c.version)
        expect(cit.fields.pageNo).toBe(c.expectedPage)
        expect(cit.fields.itemTitle).toBe(c.expectedTitle)
        expect(chunks.find((ch) => ch.keyword === "Citation")?.text).toBe(cit.text)
        expect(chunks.find((ch) => ch.keyword === "ItemVersion")?.text).toBe(c.version)
        expect(src.itemVersionId).toBe(c.version)
        expect(src.documentVersionId).toBe(c.expectedDv)
        expect(src.pageNo).toBe(c.expectedPage)
        expect(src.pdfUrl).toBe(`/v1/documents/${docId}/versions/${c.expectedDv}/pdf`)

        const pdfRes = await dispatch(new Request(`http://127.0.0.1:3000${src.pdfUrl}`, { headers: hdrs }))
        expect(pdfRes.status).toBe(200)
        expect(await pdfRes.text()).toContain(c.expectedPdfSnippet)
      }
    } finally {
      await container.close()
      store.close()
    }
  })
})
