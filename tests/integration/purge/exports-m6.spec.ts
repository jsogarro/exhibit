import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { scanCanaryResidue } from "../../../core/application/deletion/canary-scan"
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

describe("purge/exports-m6", () => {
  it("AC-36@M6: after purge, export requests are 404, export blobs are gone and each citing export row is marked source_deleted", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-purge-exp-m6-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, {
      clock,
      idGen,
      role: "worker",
      disk: {
        freeBytes: () => Promise.resolve(1024 * 1024 * 1024),
        readMountTable: () => Promise.resolve(null),
      },
    })
    const store = container.catalog as SqliteCatalogStore

    try {
      const wsId = prepared.defaultWorkspaceId
      const userId = prepared.localUserId
      const nowIso = clock.now().toISOString()
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-purge-exp" }
      const canaryNeedle = "CANARY_EXPORT_M6_99182736"

      const lease = await container.leases.acquire("blobs", "seed:purge-exp", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const pdfBytes = new TextEncoder().encode(`%PDF-1.4\n${canaryNeedle}\n%%EOF`)
      const pdfRef = await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:purge-exp", lease.epoch)

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'canary.pdf', ?, ?)").run(wsId, docId, srcId, `Title ${canaryNeedle}`, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, pdfBytes.byteLength, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, itemId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 1, 0, 'table', ?, 1, 'sum', 'canary', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
        ).run(wsId, itvId, itemId, dvId, `Table ${canaryNeedle}`, nowIso)
        db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 2, 2, 1, 1, 'text_layer')").run(wsId, itvId)
        db.prepare(
          `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, row_path_json, col_path_json, status, source)
           values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Metric', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                  (?, ?, 0, 1, 1, 1, 1, 0, 0, '2024', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                  (?, ?, 1, 0, 1, 1, 1, 0, 0, ?, null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                  (?, ?, 1, 1, 1, 1, 0, 0, 0, '42', 42, 'pos', '["Canary"]', '["2024"]', 'labelled', 'text_layer')`,
        ).run(wsId, itvId, wsId, itvId, wsId, itvId, canaryNeedle, wsId, itvId)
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
          headers: { ...hdrs, "idempotency-key": "purge-exp-m6-000001" },
          body: JSON.stringify({ subjectType: "item", subjectId: itemId, format: "csv" }),
        }),
      )
      expect(createRes.status).toBe(202)
      const created = (await createRes.json()) as { export: { id: string } }
      const exportId = created.export.id
      const rendered = await container.services.exports?.runRenderJob({
        workspaceId: wsId,
        exportId: exportId as never,
        ownerId: "worker:purge-exp-1",
      })
      expect(rendered?.sha256).toBeTruthy()
      const exportSha = rendered?.sha256 ?? ""

      // Positive control: canary string exists in blobs before purge
      const beforeScan = scanCanaryResidue({ dataRoot: dir, needles: [canaryNeedle] })
      expect(beforeScan.hits.length).toBeGreaterThan(0)
      expect(await container.blobs.exists(scope, exportSha)).toBe(true)

      // Purge and compact
      await container.services.deletion?.purgeDocument({
        workspaceId: wsId,
        documentId: docId,
        ownerId: "worker:purge-m6",
        deletedBy: userId,
      })
      await container.services.blobsGc.run("worker:gc-purge-m6")
      const compactJob = await container.sqliteJobs?.claim("w-m6", ["purge.compact"], 60_000)
      if (!compactJob) throw new Error("expected purge.compact job")
      const compactRes = await container.services.deletion?.runCompact({
        ownerId: `${compactJob.id}:1`,
        compactJobId: compactJob.id,
      })
      expect(compactRes?.status).toBe("done")

      // Export row is marked source_deleted with asset_id nulled
      const expRow = store.writer.readOnly((db) =>
        db.prepare("select state, asset_id from export where workspace_id = ? and id = ?").get(wsId, exportId),
      ) as { state: string; asset_id: string | null } | undefined
      expect(expRow).toEqual({ state: "source_deleted", asset_id: null })

      // Export blob is gone and canary scan finds zero residue
      expect(await container.blobs.exists(scope, exportSha)).toBe(false)
      const afterScan = scanCanaryResidue({ dataRoot: dir, needles: [canaryNeedle] })
      expect(afterScan.hits).toEqual([])

      // Export endpoints return 404 after purge
      const getExpRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/exports/${exportId}`, { headers: hdrs }),
      )
      expect(getExpRes.status).toBe(404)

      const dlExpRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/exports/${exportId}/download`, { headers: hdrs }),
      )
      expect(dlExpRes.status).toBe(404)

      const directExpRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${itemId}/export?format=csv`, { headers: hdrs }),
      )
      expect(directExpRes.status).toBe(404)
    } finally {
      await container.close()
    }
  })
})
