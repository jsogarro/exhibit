import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createItemSourceService } from "../../../core/application/items/source"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import type { Id } from "../../../core/domain/ids"

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

interface SeedIds {
  wsId: Id<"ws">
  userId: Id<"usr">
  tblId: Id<"itm">
  tblItvId: Id<"itv">
  chartId: Id<"itm">
  chartItvId: Id<"itv">
}

async function seedProjectedAndSourceFixture(opts: {
  container: ReturnType<typeof compose>
  store: SqliteCatalogStore
  wsId: Id<"ws">
  userId: Id<"usr">
}): Promise<SeedIds> {
  const { container, store, wsId, userId } = opts
  const idGen = createNodeIdGen({ now: () => new Date("2026-12-24T12:00:00.000Z") })
  const nowIso = "2026-12-24T12:00:00.000Z"
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-proj" }
  const lease = await container.leases.acquire("blobs", "seed:proj", 60_000)
  if (!lease) throw new Error("expected lease")
  const pdfRef = await container.blobs.put(scope, lease, new TextEncoder().encode("%PDF-1.4\n%%EOF"), { mime: "application/pdf", maxBytes: 1024 * 1024 })

  const srcId = idGen.next("src")
  const pubId = idGen.next("pub")
  const pserId = idGen.next("pser")
  const ednId = idGen.next("edn")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const tblId = idGen.next("itm")
  const tblItvId = idGen.next("itv")
  const chartId = idGen.next("itm")
  const chartItvId = idGen.next("itv")
  const artId = idGen.next("art")

  const rawChartPage = JSON.parse(readFileSync(path.join(process.cwd(), "tests/fixtures/canonical/chart-page.json"), "utf8")) as CanonicalPage
  const chartPage: CanonicalPage = {
    ...rawChartPage, workspaceId: wsId, documentId: docId, documentVersionId: dvId, pageNo: 1,
    items: [{
      ...rawChartPage.items[0], itemId: chartId, itemVersionId: chartItvId, pageNo: 1,
      title: "Source Chart", caption: "Cap", sourceLine: "Src Line",
      chart: {
        chartType: "line", panelCount: 1, stacking: "none", xKind: "time", extractionMethod: "vlm",
        axes: [{ id: "x0", role: "x", panel: 0, scale: "time", label: "Year", unit: null, ticks: [{ text: "2024", value: 2024, bbox: { x: 0.25, y: 0.5, w: 0.125, h: 0.0625 } }] }],
        series: [{
          id: idGen.next("ser"), ordinal: 0, name: "S", axisId: "x0", panel: 0, mark: "line",
          observations: [
            { id: "obs-null", x: { kind: "time", value: "2024", label: "2024" }, y: null, yText: "n/a", status: "unresolved", axisId: "x0" },
            { id: "obs-num", x: { kind: "time", value: "2025", label: "2025" }, y: 7, status: "labelled", axisId: "x0", bbox: { x: 0.3, y: 0.2, w: 0.02, h: 0.02 } },
          ],
        }],
      },
    }],
  }
  const pageRef = await container.blobs.put(scope, lease, new TextEncoder().encode(JSON.stringify(chartPage)), { mime: "application/json", maxBytes: 1024 * 1024 })
  await container.leases.release("blobs", "seed:proj", lease.epoch)

  await store.writer.write((db) => {
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
    db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'IMF', 'imf')").run(wsId, pubId)
    db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'WEO', 'weo')").run(wsId, pserId, pubId)
    db.prepare("insert into edition (workspace_id, id, series_id, label, period_date) values (?, ?, ?, 'Q1', '2025-Q1')").run(wsId, ednId, pserId)
    db.prepare("insert into document (workspace_id, id, source_id, publisher_id, series_id, edition_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?, 'p.pdf', 'P Doc', ?)").run(wsId, docId, srcId, pubId, pserId, ednId, nowIso)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, 14, 2, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, nowIso, nowIso)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp', ?, 1, ?, 'ok', ?)").run(wsId, artId, pageRef.sha256, pageRef.sha256, nowIso)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?), (?, ?, 2, 'ok', null)").run(wsId, dvId, artId, wsId, dvId)

    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?), (?, ?, ?, 'table', ?)").run(wsId, chartId, docId, nowIso, wsId, tblId, docId, nowIso)
    db.prepare(
      `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, caption, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
       values (?, ?, ?, ?, 1, 0, 'chart', 'Source Chart', 'Cap', 1, 'sum', 'ch', 'vlm', 'complete', 'mixed', 'live', ?),
              (?, ?, ?, ?, 2, 0, 'table', 'Proj Table', null, 1, 'sum', 'tb', 'text_layer', 'complete', 'mixed', 'live', ?)`,
    ).run(wsId, chartItvId, chartId, dvId, nowIso, wsId, tblItvId, tblId, dvId, nowIso)
    db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, unit_note, extraction_method) values (?, ?, 2, 5, 1, 1, 'USD', 'text_layer')").run(wsId, tblItvId)
    db.prepare(
      `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, footnotes_json, row_header_ids_json, col_header_ids_json, row_path_json, col_path_json, text_layer, bbox_x, bbox_y, bbox_w, bbox_h, status, source)
       values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Metric', null, null, null, null, null, '["f1"]', '{}', '["h1"]', '[]', '[]', 'match', 0.1, 0.1, 0.1, 0.1, 'labelled', 'text_layer'),
              (?, ?, 1, 1, 1, 1, 0, 0, 0, '10', 10, 'pos', '$', 1000, '2024', null, null, null, '[]', '[]', 'match', null, null, null, null, 'labelled', 'text_layer'),
              (?, ?, 1, 2, 1, 1, 0, 0, 0, '20', 20, null, '$', 1000000, null, null, null, null, '[]', '[]', null, null, null, null, null, 'interpolated', 'text_layer'),
              (?, ?, 1, 3, 1, 1, 0, 0, 0, '30', 30, null, '$', 1000000000, null, null, null, null, '[]', '[]', null, null, null, null, null, 'unresolved', 'text_layer'),
              (?, ?, 1, 4, 1, 1, 0, 0, 0, '40', 40, null, '$', 1000000000000, null, null, null, null, '[]', '[]', null, null, null, null, null, 'labelled', 'text_layer')`,
    ).run(wsId, tblItvId, wsId, tblItvId, wsId, tblItvId, wsId, tblItvId, wsId, tblItvId)
  })
  return { wsId, userId, tblId, tblItvId, chartId, chartItvId }
}

describe("items/projected-and-source", () => {
  it("loads projected tables with all unit scales and resolves every source field and observation variant", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w13-proj-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock, role: "worker",
      disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024), readMountTable: () => Promise.resolve(null) },
    })
    const store = container.catalog as SqliteCatalogStore

    try {
      const ids = await seedProjectedAndSourceFixture({
        container,
        store,
        wsId: prepared.defaultWorkspaceId,
        userId: prepared.localUserId,
      })
      const principal = { kind: "user" as const, userId: ids.userId, workspaceId: ids.wsId, role: "owner" as const, via: "local" as const }

      const invalidVer = await container.services.itemData?.getItemData(principal, ids.tblId, { versionId: "bad" as Id<"itv"> })
      expect(invalidVer).toBeNull()

      const tblData = await container.services.itemData?.getItemData(principal, ids.tblId)
      expect(tblData?.table?.cells.map((c) => c.unit?.scale)).toEqual([undefined, 1e3, 1e6, 1e9, 1e12])
      expect(tblData?.table?.cells[0]?.bbox).toEqual({ x: 0.1, y: 0.1, w: 0.1, h: 0.1 })
      expect(tblData?.table?.cells[0]?.rowHeaderIds).toEqual([])
      expect(tblData?.table?.cells[0]?.colHeaderIds).toEqual(["h1"])

      const src = container.services.itemSource
      expect((await src?.getItemSource(principal, ids.chartId, { field: "title" }))?.target?.value).toBe("Source Chart")
      expect((await src?.getItemSource(principal, ids.chartId, { field: "caption" }))?.target?.value).toBe("Cap")
      expect((await src?.getItemSource(principal, ids.chartId, { field: "source_line" }))?.target?.value).toBe("Src Line")
      expect((await src?.getItemSource(principal, ids.chartId, { field: "publisher" }))?.target?.value).toBe("IMF")
      expect((await src?.getItemSource(principal, ids.chartId, { field: "edition_date" }))?.target?.value).toBe("2025-Q1")
      expect((await src?.getItemSource(principal, ids.chartId, { field: "axis_label", axisId: "x0" }))?.target?.bbox).toEqual({ x: 0.25, y: 0.5, w: 0.125, h: 0.0625 })
      expect((await src?.getItemSource(principal, ids.chartId, { field: "unit" }))?.target?.value).toBeNull()
      expect((await src?.getItemSource(principal, ids.chartId, { observationId: "obs-null" }))?.target?.value).toBe("n/a")
      expect((await src?.getItemSource(principal, ids.chartId, { observationId: "obs-num" }))?.target?.value).toBe("7")

      const noBlobSrc = createItemSourceService(store.writer)
      expect((await noBlobSrc.getItemSource(principal, ids.chartId, { field: "title" }))?.target?.value).toBe("Source Chart")
      expect(await noBlobSrc.getItemSource(principal, ids.chartId, { observationId: "obs-num" })).toBeNull()
    } finally {
      await container.close()
    }
  })
})
