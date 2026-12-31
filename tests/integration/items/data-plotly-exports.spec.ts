import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import sharp from "sharp"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import type { Id } from "../../../core/domain/ids"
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

describe("items/data-plotly-exports", () => {
  it("serves projected charts, canonical tables, plotly redraws, extended source queries, and async exports across formats and error paths", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w13-full-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, {
      clock,
      idGen,
      role: "worker",
      disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024), readMountTable: () => Promise.resolve(null) },
    })
    const store = container.catalog as SqliteCatalogStore

    try {
      const wsId = prepared.defaultWorkspaceId
      const userId = prepared.localUserId
      const nowIso = clock.now().toISOString()
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-w13-full" }

      const lease = await container.leases.acquire("blobs", "seed:w13-full", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const pdfRef = await container.blobs.put(scope, lease, new TextEncoder().encode("%PDF-1.4\nfull\n%%EOF"), {
        mime: "application/pdf",
        maxBytes: 1024 * 1024,
      })
      const jpgBytes = new Uint8Array(
        await sharp({ create: { width: 120, height: 80, channels: 3, background: { r: 20, g: 40, b: 80 } } })
          .jpeg()
          .toBuffer(),
      )
      const jpgRef = await container.blobs.put(scope, lease, jpgBytes, { mime: "image/jpeg", maxBytes: 1024 * 1024 })
      const rawTablePage = JSON.parse(
        readFileSync(path.join(process.cwd(), "tests/fixtures/canonical/table-page.json"), "utf8"),
      ) as CanonicalPage

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const projChartId = idGen.next("itm")
      const projChartItvId = idGen.next("itv")
      const serId = idGen.next("ser")
      const tblId = idGen.next("itm")
      const tblItvId = idGen.next("itv")
      const figOnlyId = idGen.next("itm")
      const figOnlyItvId = idGen.next("itv")
      const artId = idGen.next("art")
      const pageAssetId = idGen.next("ast")

      const tablePage: CanonicalPage = {
        ...rawTablePage,
        workspaceId: wsId,
        documentId: docId,
        documentVersionId: dvId,
        items: [{ ...rawTablePage.items[0], itemId: tblId, itemVersionId: tblItvId }],
      }
      const tblPageRef = await container.blobs.put(
        scope,
        lease,
        new TextEncoder().encode(JSON.stringify(tablePage)),
        { mime: "application/json", maxBytes: 1024 * 1024 },
      )
      await container.leases.release("blobs", "seed:w13-full", lease.epoch)

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'full.pdf', 'Full Doc', ?)").run(wsId, docId, srcId, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, 20, 2, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)").run(wsId, artId, tblPageRef.sha256, tblPageRef.sha256, nowIso)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dvId, artId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 2, 'ok')").run(wsId, dvId)
        db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/jpeg', 2, 120, 80, 120, ?)").run(wsId, pageAssetId, dvId, jpgRef.sha256, nowIso)

        // Projected chart (no canonical blob, tests loadProjectedChart + JPEG->PNG crop conversion)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, projChartId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 2, 0, 'chart', 'Projected Rate', 1, 'sum', ?, 'proj rate', 'vlm', 'complete', 'mixed', 'live', ?)`,
        ).run(wsId, projChartItvId, projChartId, dvId, jpgRef.sha256, nowIso)
        db.prepare("insert into chart (workspace_id, item_version_id, chart_type, panel_count, stacking, x_kind, extraction_method, precision_note) values (?, ?, 'line', 1, 'none', 'time', 'vlm', 'approx')").run(wsId, projChartItvId)
        db.prepare("insert into chart_axis (workspace_id, item_version_id, axis_id, role, panel, label, unit, scale) values (?, ?, 'x0', 'x', 0, 'Year', null, 'time'), (?, ?, 'y0', 'y_left', 0, 'Rate', '%', 'linear')").run(wsId, projChartItvId, wsId, projChartItvId)
        db.prepare("insert into series (workspace_id, id, item_version_id, ordinal, name, axis_id, panel, mark, unit) values (?, ?, ?, 0, 'Rate', 'y0', 0, 'line', '%')").run(wsId, serId, projChartItvId)
        db.prepare(
          `insert into observation (workspace_id, series_id, x_ord, x_label, x_time, x_num, y_num, y_text, y_low, y_high, status, error_abs, error_basis, text_layer, src_x, src_y)
           values (?, ?, 0, '2023', '2023-12-31', null, 3.5, '3.5%', 3.4, 3.6, 'labelled', null, null, 'match', 0.2, 0.3),
                  (?, ?, 1, '2024', null, 2024, 4.0, null, null, null, 'interpolated', 0.2, 'model_estimate', 'no_text_layer', null, null),
                  (?, ?, 2, '2025', null, null, null, 'n.a.', null, null, 'unresolved', null, null, null, null, null)`,
        ).run(wsId, serId, wsId, serId, wsId, serId)

        // Canonical table item
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, tblId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 1, 0, 'table', 'Canonical Table', 1, 'sum', 'table', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
        ).run(wsId, tblItvId, tblId, dvId, nowIso)

        // Figures-only item (no chart or table rows)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, figOnlyId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 2, 1, 'chart', 'Figures Only', 1, 'sum', 'fig', 'vlm', 'figures_only', 'unresolved', 'live', ?)`,
        ).run(wsId, figOnlyItvId, figOnlyId, dvId, nowIso)
      })

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}`, "content-type": "application/json" }

      // Projected chart /data with explicit version and /plotly
      const dataRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${projChartId}/data?version=${projChartItvId}`, { headers: hdrs }))
      expect(dataRes.status).toBe(200)
      const dataBody = (await dataRes.json()) as { provenanceBadge: string; chart: { series: { observations: unknown[] }[] } }
      expect(dataBody.provenanceBadge).toBe("mixed")
      expect(dataBody.chart.series[0].observations).toHaveLength(3)

      const plotlyRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${projChartId}/plotly`, { headers: hdrs }))
      expect(plotlyRes.status).toBe(200)
      const plotlyBody = (await plotlyRes.json()) as { approximate: boolean; shape: string; redraw: { data: unknown[] } }
      expect(plotlyBody.approximate).toBe(true)
      expect(plotlyBody.shape).toBe("line")
      expect(plotlyBody.redraw.data).toHaveLength(1)

      // Table /plotly returns redraw: null with no_chart_data
      const tblPlotly = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${tblId}/plotly`, { headers: hdrs }))
      expect(tblPlotly.status).toBe(200)
      expect((await tblPlotly.json()) as { redrawReason: string }).toMatchObject({ redraw: null, redrawReason: "no_chart_data" })

      // Chart CSV/TSV export + JPEG->PNG crop download + figures-only export
      const chartCsv = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${projChartId}/export?format=csv`, { headers: hdrs }))
      expect(chartCsv.status).toBe(200)
      expect(await chartCsv.text()).toContain("Rate (%)")

      const jpgCropDl = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${projChartId}/crop?download=true`, { headers: hdrs }))
      expect(jpgCropDl.status).toBe(200)
      expect(jpgCropDl.headers.get("content-type")).toBe("image/png")

      const figExport = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${figOnlyId}/export?format=tsv`, { headers: hdrs }))
      expect(figExport.status).toBe(200)
      expect(await figExport.text()).toContain("Source\t")

      // Source resolver: table unit, unknown observation/cell 404, explicit version
      const tblUnitSrc = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${tblId}/source?version=${tblItvId}&field=unit`, { headers: hdrs }))
      expect(tblUnitSrc.status).toBe(200)
      expect((await tblUnitSrc.json()) as { target: { value: string } }).toMatchObject({ target: { value: "USD millions" } })

      const badObsSrc = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${projChartId}/source?observationId=missing`, { headers: hdrs }))
      expect(badObsSrc.status).toBe(404)
      const badCellSrc = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${tblId}/source?cellId=missing`, { headers: hdrs }))
      expect(badCellSrc.status).toBe(404)

      // Async export PNG + TSV + GET /v1/exports/{id} + render job skipped branches + 404s
      const pngCreate = await dispatch(
        new Request("http://127.0.0.1:3000/v1/exports", {
          method: "POST",
          headers: { ...hdrs, "idempotency-key": "full-png-exp-000001" },
          body: JSON.stringify({ subjectType: "item", subjectId: projChartId, format: "png", view: "crop" }),
        }),
      )
      expect(pngCreate.status).toBe(202)
      const pngExp = (await pngCreate.json()) as { export: { id: Id<"exp"> } }
      const preGet = await dispatch(new Request(`http://127.0.0.1:3000/v1/exports/${pngExp.export.id}`, { headers: hdrs }))
      expect(preGet.status).toBe(200)
      expect((await preGet.json()) as { downloadUrl: null }).toMatchObject({ downloadUrl: null })

      const preDl = await dispatch(new Request(`http://127.0.0.1:3000/v1/exports/${pngExp.export.id}/download`, { headers: hdrs }))
      expect(preDl.status).toBe(404)

      const rendered = await container.services.exports?.runRenderJob({
        workspaceId: wsId,
        exportId: pngExp.export.id,
        ownerId: "w:png-1",
      })
      expect(rendered?.assetId).toBeTruthy()
      const postGet = await dispatch(new Request(`http://127.0.0.1:3000/v1/exports/${pngExp.export.id}`, { headers: hdrs }))
      expect(postGet.status).toBe(200)
      expect((await postGet.json()) as { downloadUrl: string }).toMatchObject({ downloadUrl: `/v1/exports/${pngExp.export.id}/download` })

      const postDl = await dispatch(new Request(`http://127.0.0.1:3000/v1/exports/${pngExp.export.id}/download`, { headers: hdrs }))
      expect(postDl.status).toBe(200)
      expect(postDl.headers.get("content-type")).toBe("image/png")

      // Skipped render job cases: not_found and not_ready
      const missingRender = await container.services.exports?.runRenderJob({
        workspaceId: wsId,
        exportId: idGen.next("exp"),
        ownerId: "w:missing",
      })
      expect(missingRender?.skippedReason).toBe("not_found")

      // Invalid IDs return 404 cleanly
      expect((await dispatch(new Request("http://127.0.0.1:3000/v1/items/bad/data", { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request("http://127.0.0.1:3000/v1/items/bad/plotly", { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request("http://127.0.0.1:3000/v1/items/bad/citation", { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request("http://127.0.0.1:3000/v1/exports/bad", { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request("http://127.0.0.1:3000/v1/exports/bad/download", { headers: hdrs }))).status).toBe(404)
      expect(
        (
          await dispatch(
            new Request("http://127.0.0.1:3000/v1/exports", {
              method: "POST",
              headers: { ...hdrs, "idempotency-key": "full-bad-exp-000001" },
              body: JSON.stringify({ subjectType: "item", subjectId: "bad", format: "csv" }),
            }),
          )
        ).status,
      ).toBe(404)
    } finally {
      await container.close()
    }
  })
})
