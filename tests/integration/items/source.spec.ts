import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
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

describe("items/source", () => {
  it("AC-77: every item metadata field, point and cell resolves through /source to its page and bbox; publisher and edition date resolve to their page", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-item-source-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const userId = prepared.localUserId
      const nowIso = clock.now().toISOString()
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-source" }

      const rawTablePage = JSON.parse(
        readFileSync(path.join(process.cwd(), "tests/fixtures/canonical/table-page.json"), "utf8"),
      ) as CanonicalPage
      const rawChartPage = JSON.parse(
        readFileSync(path.join(process.cwd(), "tests/fixtures/canonical/chart-page.json"), "utf8"),
      ) as CanonicalPage

      const srcId = idGen.next("src")
      const pubId = idGen.next("pub")
      const pserId = idGen.next("pser")
      const ednId = idGen.next("edn")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const tableItemId = idGen.next("itm")
      const tableItvId = idGen.next("itv")
      const chartItemId = idGen.next("itm")
      const chartItvId = idGen.next("itv")
      const tableArtId = idGen.next("art")
      const chartArtId = idGen.next("art")

      const tablePage: CanonicalPage = {
        ...rawTablePage,
        workspaceId: wsId,
        documentId: docId,
        documentVersionId: dvId,
        items: [{ ...rawTablePage.items[0], itemId: tableItemId, itemVersionId: tableItvId }],
      }
      const chartPage: CanonicalPage = {
        ...rawChartPage,
        workspaceId: wsId,
        documentId: docId,
        documentVersionId: dvId,
        items: [{ ...rawChartPage.items[0], itemId: chartItemId, itemVersionId: chartItvId }],
      }

      const lease = await container.leases.acquire("blobs", "seed:source", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const pdfRef = await container.blobs.put(scope, lease, new TextEncoder().encode("%PDF-1.4\nsrc\n%%EOF"), {
        mime: "application/pdf",
        maxBytes: 1024 * 1024,
      })
      const tRef = await container.blobs.put(scope, lease, new TextEncoder().encode(JSON.stringify(tablePage)), {
        mime: "application/json",
        maxBytes: 1024 * 1024,
      })
      const cRef = await container.blobs.put(scope, lease, new TextEncoder().encode(JSON.stringify(chartPage)), {
        mime: "application/json",
        maxBytes: 1024 * 1024,
      })
      await container.leases.release("blobs", "seed:source", lease.epoch)

      await store.writer.write((db) => {
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Central Bank', 'cb')").run(wsId, pubId)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'MPR', 'mpr')").run(wsId, pserId, pubId)
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'Q1 2025', '2025-03-31', '2025-04-10')").run(wsId, ednId, pserId)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'mpr.pdf', 'Monetary Policy Report', ?, ?, ?, ?)").run(wsId, docId, srcId, pubId, pserId, ednId, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, 20, 2, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)").run(wsId, tableArtId, tRef.sha256, tRef.sha256, nowIso)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)").run(wsId, chartArtId, cRef.sha256, cRef.sha256, nowIso)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dvId, tableArtId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 2, 'ok', ?)").run(wsId, dvId, chartArtId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, tableItemId, docId, nowIso)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, chartItemId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 1, 0, 'table', 'Consolidated Revenue and Operating Income', 1, 'Table 1. In millions of USD.', 'sum', 0.08, 0.12, 0.84, 0.35, 'rev', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
        ).run(wsId, tableItvId, tableItemId, dvId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 2, 0, 'chart', 'Policy Rate Trajectory', 1, 'Figure 1. Central bank policy rate (%).', 'sum', 0.1, 0.15, 0.8, 0.45, 'rate', 'vlm', 'complete', 'mixed', 'live', ?)`,
        ).run(wsId, chartItvId, chartItemId, dvId, nowIso)
      })

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      // Metadata fields with bbox on chart
      for (const field of ["title", "caption", "axis_label", "unit", "source_line"] as const) {
        const res = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/items/${chartItemId}/source?field=${field}`, { headers: hdrs }),
        )
        expect(res.status, field).toBe(200)
        const body = (await res.json()) as {
          pageNo: number
          bbox: { x: number; y: number; w: number; h: number } | null
          target?: { kind: string; field?: string; pageNo: number; bbox: { x: number; y: number; w: number; h: number } | null; value: string | null }
        }
        expect(body.pageNo).toBe(2)
        expect(body.target?.kind).toBe("field")
        expect(body.target?.field).toBe(field)
        expect(body.target?.pageNo).toBe(2)
        expect(body.target?.bbox).not.toBeNull()
        expect(body.target?.value).toBeTruthy()
      }

      // Document-level fields without bbox resolve to page 1
      for (const [field, expectedVal] of [
        ["publisher", "Central Bank"],
        ["edition_date", "2025-04-10"],
      ] as const) {
        const res = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/items/${chartItemId}/source?field=${field}`, { headers: hdrs }),
        )
        expect(res.status, field).toBe(200)
        const body = (await res.json()) as {
          pageNo: number
          bbox: unknown
          target?: { kind: string; field?: string; pageNo: number; bbox: unknown; value: string | null }
        }
        expect(body.target?.kind).toBe("field")
        expect(body.target?.field).toBe(field)
        expect(body.target?.pageNo).toBe(1)
        expect(body.target?.bbox).toBeNull()
        expect(body.target?.value).toBe(expectedVal)
      }

      // Observation point resolves to its page and bbox
      const obsId = rawChartPage.items[0].chart?.series[0].observations[1].id ?? ""
      expect(obsId).toBeTruthy()
      const obsRes = await dispatch(
        new Request(
          `http://127.0.0.1:3000/v1/items/${chartItemId}/source?observationId=${encodeURIComponent(obsId)}`,
          { headers: hdrs },
        ),
      )
      expect(obsRes.status).toBe(200)
      const obsBody = (await obsRes.json()) as {
        pageNo: number
        bbox: { x: number; y: number; w: number; h: number } | null
        target?: { kind: string; id?: string; pageNo: number; bbox: { x: number; y: number; w: number; h: number } | null }
      }
      expect(obsBody.target?.kind).toBe("observation")
      expect(obsBody.target?.id).toBe(obsId)
      expect(obsBody.target?.pageNo).toBe(2)
      expect(obsBody.target?.bbox).toEqual({ x: 0.47, y: 0.28, w: 0.04, h: 0.04 })

      // Table cell resolves to its page and bbox
      const cellId = rawTablePage.items[0].table?.cells[4].id ?? ""
      expect(cellId).toBeTruthy()
      const cellRes = await dispatch(
        new Request(
          `http://127.0.0.1:3000/v1/items/${tableItemId}/source?cellId=${encodeURIComponent(cellId)}`,
          { headers: hdrs },
        ),
      )
      expect(cellRes.status).toBe(200)
      const cellBody = (await cellRes.json()) as {
        pageNo: number
        target?: { kind: string; id?: string; pageNo: number; bbox: { x: number; y: number; w: number; h: number } | null }
      }
      expect(cellBody.target?.kind).toBe("cell")
      expect(cellBody.target?.id).toBe(cellId)
      expect(cellBody.target?.pageNo).toBe(1)
      expect(cellBody.target?.bbox).toEqual({ x: 0.36, y: 0.22, w: 0.28, h: 0.08 })
    } finally {
      await container.close()
      store.close()
    }
  })
})
