import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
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

describe("retention/sweep-m6", () => {
  it("AC-128@M6: export files older than 7 days are deleted and the export row stays marked expired; a new request re-renders", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ret-m6-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const userId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-ret-m6" }
      const nowIso = clock.now().toISOString()

      const lease = await container.leases.acquire("blobs", "seed:ret-m6", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\nexport-retention\n%%EOF")
      const pdfRef = await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:ret-m6", lease.epoch)

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'ret.pdf', 'Retention Report', ?)").run(wsId, docId, srcId, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, pdfBytes.byteLength, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, itemId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 1, 0, 'table', 'Revenue', 1, 'sum', 'revenue', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
        ).run(wsId, itvId, itemId, dvId, nowIso)
        db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 2, 2, 1, 1, 'text_layer')").run(wsId, itvId)
        db.prepare(
          `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, row_path_json, col_path_json, status, source)
           values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Metric', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                  (?, ?, 0, 1, 1, 1, 1, 0, 0, '2024', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                  (?, ?, 1, 0, 1, 1, 1, 0, 0, 'Sales', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                  (?, ?, 1, 1, 1, 1, 0, 0, 0, '100', 100, 'pos', '["Sales"]', '["2024"]', 'labelled', 'text_layer')`,
        ).run(wsId, itvId, wsId, itvId, wsId, itvId, wsId, itvId)
      })

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = {
        host: "127.0.0.1:3000",
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
      }

      const createRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/exports", {
          method: "POST",
          headers: { ...hdrs, "idempotency-key": "export-ret-old-000001" },
          body: JSON.stringify({ subjectType: "item", subjectId: itemId, format: "csv" }),
        }),
      )
      expect(createRes.status).toBe(202)
      const created = (await createRes.json()) as { export: { id: string }; job: { id: string } }
      expect(container.services.exports).toBeDefined()
      const rendered1 = await container.services.exports?.runRenderJob({
        workspaceId: wsId,
        exportId: created.export.id as never,
        ownerId: "worker:ret-1",
      })
      expect(rendered1?.sha256).toBeTruthy()
      const oldSha = rendered1?.sha256 ?? ""

      nowMs += 5 * 86_400_000
      const youngRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/exports", {
          method: "POST",
          headers: { ...hdrs, "idempotency-key": "export-ret-young-0001" },
          body: JSON.stringify({ subjectType: "item", subjectId: itemId, format: "tsv" }),
        }),
      )
      expect(youngRes.status).toBe(202)
      const youngCreated = (await youngRes.json()) as { export: { id: string } }
      const renderedYoung = await container.services.exports?.runRenderJob({
        workspaceId: wsId,
        exportId: youngCreated.export.id as never,
        ownerId: "worker:ret-2",
      })
      expect(renderedYoung?.sha256).toBeTruthy()

      // Advance to day 8 (> 7 days for old export, 3 days for young export)
      nowMs += 3 * 86_400_000
      const sweepRes = await container.services.retention.sweep()
      expect(sweepRes.deleted.exportsExpired).toBe(1)

      // Old export stays marked expired with asset_id nulled; young export stays ready
      const oldRow = store.writer.readOnly((db) =>
        db.prepare("select state, asset_id from export where workspace_id = ? and id = ?").get(wsId, created.export.id),
      ) as { state: string; asset_id: string | null } | undefined
      expect(oldRow).toEqual({ state: "expired", asset_id: null })

      const youngRow = store.writer.readOnly((db) =>
        db.prepare("select state, asset_id from export where workspace_id = ? and id = ?").get(wsId, youngCreated.export.id),
      ) as { state: string; asset_id: string | null } | undefined
      expect(youngRow?.state).toBe("ready")
      expect(youngRow?.asset_id).not.toBeNull()

      // blobs.gc deletes the unreferenced export blob file
      const gcRes = await container.services.blobsGc.run("worker:gc-ret")
      expect(gcRes.deleted).toBeGreaterThanOrEqual(1)
      expect(await container.blobs.exists(scope, oldSha)).toBe(false)

      // A new request re-renders successfully
      const reRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/exports", {
          method: "POST",
          headers: { ...hdrs, "idempotency-key": "export-ret-new-000001" },
          body: JSON.stringify({ subjectType: "item", subjectId: itemId, format: "csv" }),
        }),
      )
      expect(reRes.status).toBe(202)
      const reCreated = (await reRes.json()) as { export: { id: string } }
      const rendered2 = await container.services.exports?.runRenderJob({
        workspaceId: wsId,
        exportId: reCreated.export.id as never,
        ownerId: "worker:ret-3",
      })
      expect(rendered2?.sha256).toBeTruthy()
      const dlRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/exports/${reCreated.export.id}/download`, {
          headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
        }),
      )
      expect(dlRes.status).toBe(200)
    } finally {
      await container.close()
      store.close()
    }
  })
})
