import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runDocumentPurge } from "../../../core/application/deletion/purge"

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("purge/fk-graph", () => {
  it("AC-36: a generated fixture filling every 0001 table purges one document with foreign_key_check empty and the other document intact", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-fk-graph-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "seed" }
      const now = clock.now().toISOString()

      const pdf1 = new TextEncoder().encode("%PDF-1.4 fk-doc-1")
      const pdf2 = new TextEncoder().encode("%PDF-1.4 fk-doc-2")
      const art1 = new TextEncoder().encode('{"doc":1}')
      const art2 = new TextEncoder().encode('{"doc":2}')
      const sha1 = createHash("sha256").update(pdf1).digest("hex")
      const sha2 = createHash("sha256").update(pdf2).digest("hex")
      const artSha1 = createHash("sha256").update(art1).digest("hex")
      const artSha2 = createHash("sha256").update(art2).digest("hex")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), pdf1, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), pdf2, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), art1, { mime: "application/json", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), art2, { mime: "application/json", maxBytes: 1024 * 1024 })

      const srcId = idGen.next("src")
      const pub1 = idGen.next("pub")
      const pser1 = idGen.next("pser")
      const edn1 = idGen.next("edn")
      const doc1 = idGen.next("doc")
      const dv1 = idGen.next("dv")
      const artId1 = idGen.next("art")
      const itm1 = idGen.next("itm")
      const itv1 = idGen.next("itv")
      const ser1 = idGen.next("ser")
      const imt1 = idGen.next("imt")
      const cor1 = idGen.next("cor")
      const fam1 = idGen.next("fam")
      const lin1 = idGen.next("lin")
      const chg1 = idGen.next("chg")
      const col1 = idGen.next("col")
      const cmb1 = idGen.next("cmb")
      const svs1 = idGen.next("svs")
      const alr1 = idGen.next("alr")
      const aev1 = idGen.next("aev")
      const ntf1 = idGen.next("ntf")
      const cmt1 = idGen.next("cmt")
      const ast1 = idGen.next("ast")
      const exp1 = idGen.next("exp")
      const rpt1 = idGen.next("rpt")
      const rpv1 = idGen.next("rpv")
      const dash1 = idGen.next("dash")
      const dbv1 = idGen.next("dbv")
      const prp1 = idGen.next("prp")
      const upb1 = idGen.next("upb")
      const up1 = idGen.next("up")

      const doc2 = idGen.next("doc")
      const dv2 = idGen.next("dv")
      const artId2 = idGen.next("art")
      const itm2 = idGen.next("itm")
      const itv2 = idGen.next("itv")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Pub 1', 'pub-1')").run(wsId, pub1)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug, detect_rules_json) values (?, ?, ?, 'Series 1', 'series-1', '[]')").run(wsId, pser1, pub1)
        db.prepare("insert into edition (workspace_id, id, series_id, label) values (?, ?, ?, '2026Q1')").run(wsId, edn1, pser1)

        // Doc 1 (to be purged) across all dependent tables
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'd1.pdf', 'Doc 1', ?, ?, ?, ?)").run(wsId, doc1, srcId, pub1, pser1, edn1, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv1, doc1, sha1, pdf1.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv1, wsId, doc1)
        db.prepare("insert into upload_batch (workspace_id, id, source_id, state, created_at) values (?, ?, ?, 'closed', ?)").run(wsId, upb1, srcId, now)
        db.prepare("insert into inbox_item (workspace_id, id, batch_id, source_id, locator, filename, state, document_id, document_version_id, created_at, updated_at) values (?, ?, ?, ?, 'd1.pdf', 'd1.pdf', 'ready', ?, ?, ?, ?)").run(wsId, up1, upb1, srcId, doc1, dv1, now, now)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)").run(wsId, artId1, sha1, artSha1, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dv1, artId1)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itm1, doc1, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'C1', 1, 's', 'c1', 'stage1', 'live', ?)").run(wsId, itv1, itm1, dv1, now)
        db.prepare("insert into item_match (workspace_id, id, document_version_id, new_item_version_id, candidate_item_id, features_json, decision, created_at) values (?, ?, ?, ?, ?, '{}', 'matched', ?)").run(wsId, imt1, dv1, itv1, itm1, now)
        db.prepare("insert into chart (workspace_id, item_version_id, chart_type, extraction_method) values (?, ?, 'line', 'vlm')").run(wsId, itv1)
        db.prepare("insert into chart_axis (workspace_id, item_version_id, axis_id, role, scale) values (?, ?, 'x', 'x', 'categorical')").run(wsId, itv1)
        db.prepare("insert into series (workspace_id, id, item_version_id, ordinal, name, axis_id, mark) values (?, ?, ?, 0, 'S1', 'x', 'line')").run(wsId, ser1, itv1)
        db.prepare("insert into observation (workspace_id, series_id, x_ord, x_label, y_num, status) values (?, ?, 0, 'Q1', 10, 'labelled')").run(wsId, ser1)
        db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 1, 1, 0, 0, 'text_layer')").run(wsId, itv1)
        db.prepare("insert into table_cell (workspace_id, item_version_id, r, c, is_header, text, row_path_json, col_path_json, status, source) values (?, ?, 0, 0, 0, '10', '[]', '[]', 'labelled', 'text_layer')").run(wsId, itv1)
        db.prepare("insert into correction (workspace_id, id, item_version_id, target_type, target_key, old_value_json, new_value_json, author_id, created_at) values (?, ?, ?, 'item_field', 'title', '\"C1\"', '\"C1b\"', ?, ?)").run(wsId, cor1, itv1, usrId, now)
        db.prepare("insert into chart_family (workspace_id, id, series_id, title, kind, created_by, created_at) values (?, ?, ?, 'C1', 'chart', 'auto', ?)").run(wsId, fam1, pser1, now)
        db.prepare("insert into chart_family_member (workspace_id, family_id, item_id, edition_id, score, method, status) values (?, ?, ?, ?, 1.0, 'm', 'auto')").run(wsId, fam1, itm1, edn1)
        db.prepare("insert into series_lineage (workspace_id, id, family_id, label) values (?, ?, ?, 'S1')").run(wsId, lin1, fam1)
        db.prepare("insert into series_lineage_member (workspace_id, lineage_id, series_id, edition_id, score, status) values (?, ?, ?, ?, 1.0, 'auto')").run(wsId, lin1, ser1, edn1)
        db.prepare("insert into series_change (workspace_id, id, lineage_id, to_edition_id, document_version_id, x_key, change_type, detected_at) values (?, ?, ?, ?, ?, 'Q1', 'appended', ?)").run(wsId, chg1, lin1, edn1, dv1, now)
        db.prepare("insert into collection (workspace_id, id, name, owner_id, created_at, updated_at) values (?, ?, 'Col', ?, ?, ?)").run(wsId, col1, usrId, now, now)
        db.prepare("insert into collection_member (workspace_id, collection_id, id, member_type, item_id, pinned_item_version_id, position, added_by, added_at) values (?, ?, ?, 'item', ?, ?, 0, ?, ?)").run(wsId, col1, cmb1, itm1, itv1, usrId, now)
        db.prepare("insert into saved_search (workspace_id, id, owner_id, name, query_json, created_at) values (?, ?, ?, 'S', '{}', ?)").run(wsId, svs1, usrId, now)
        db.prepare("insert into alert_rule (workspace_id, id, saved_search_id, cadence, channels_json, created_at) values (?, ?, ?, 'on_ingest', '[]', ?)").run(wsId, alr1, svs1, now)
        db.prepare("insert into alert_event (workspace_id, id, rule_id, item_id, item_version_id, document_version_id, kind, dedup_key, created_at) values (?, ?, ?, ?, ?, ?, 'new_item', 'k1', ?)").run(wsId, aev1, alr1, itm1, itv1, dv1, now)
        db.prepare("insert into notification (workspace_id, id, user_id, alert_event_id, kind, payload_json, created_at) values (?, ?, ?, ?, 'new_item', ?, ?)").run(wsId, ntf1, usrId, aev1, JSON.stringify({ ids: [itm1], kind: "new_item", links: [] }), now)
        db.prepare("insert into comment (workspace_id, id, target_type, target_id, item_version_id, author_id, body, created_at) values (?, ?, 'item', ?, ?, ?, 'Keep me', ?)").run(wsId, cmt1, itm1, itv1, usrId, now)
        db.prepare("insert into index_state (workspace_id, document_version_id, index_name, generation, keyword_state, vector_state, image_state, updated_at) values (?, ?, 'default', 1, 'ready', 'disabled', 'disabled', ?)").run(wsId, dv1, now)
        db.prepare("insert into legacy_map (workspace_id, legacy_db_id, legacy_record_id, item_id, item_version_id) values (?, 'leg', 1, ?, ?)").run(wsId, itm1, itv1)
        db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, created_at) values (?, ?, ?, 'pdf', ?, 'application/pdf', ?)").run(wsId, ast1, dv1, sha1, now)
        db.prepare("insert into export (workspace_id, id, subject_type, subject_id, format, asset_id, created_by, created_at) values (?, ?, 'item', ?, 'csv', ?, ?, ?)").run(wsId, exp1, itm1, ast1, usrId, now)
        db.prepare("insert into report (workspace_id, id, title, owner_id, created_at) values (?, ?, 'R1', ?, ?)").run(wsId, rpt1, usrId, now)
        db.prepare("insert into report_version (workspace_id, id, report_id, version_no, spec_json, pdf_sha256, created_at) values (?, ?, ?, 1, '{}', ?, ?)").run(wsId, rpv1, rpt1, sha1, now)
        db.prepare("insert into report_source (workspace_id, report_version_id, item_version_id) values (?, ?, ?)").run(wsId, rpv1, itv1)
        db.prepare("insert into dashboard (workspace_id, id, title, owner_id, created_at) values (?, ?, 'D1', ?, ?)").run(wsId, dash1, usrId, now)
        db.prepare("insert into dashboard_version (workspace_id, id, dashboard_id, version_no, origin, definition_json, created_at) values (?, ?, ?, 1, 'prompt', '{}', ?)").run(wsId, dbv1, dash1, now)
        db.prepare("insert into dashboard_tile (workspace_id, dashboard_version_id, tile_id, kind, binding_type, binding_id, pinned_item_version_id, x, y, w, h) values (?, ?, 't1', 'chart', 'item', ?, ?, 0, 0, 4, 4)").run(wsId, dbv1, itm1, itv1)
        db.prepare("insert into dashboard_proposal (workspace_id, id, dashboard_id, from_document_version_id, proposal_json, state, created_at) values (?, ?, ?, ?, '{}', 'open', ?)").run(wsId, prp1, dash1, dv1, now)
        db.prepare("insert into user_view (workspace_id, user_id, item_id, viewed_at) values (?, ?, ?, ?)").run(wsId, usrId, itm1, now)
        db.prepare("insert into user_state (workspace_id, user_id, last_visit_at) values (?, ?, ?)").run(wsId, usrId, now)

        // Doc 2 (intact survivor)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'd2.pdf', 'Doc 2', ?)").run(wsId, doc2, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv2, doc2, sha2, pdf2.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv2, wsId, doc2)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp2', ?, 1, ?, 'ok', ?)").run(wsId, artId2, sha2, artSha2, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dv2, artId2)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itm2, doc2, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'C2', 1, 's', 'c2', 'stage1', 'live', ?)").run(wsId, itv2, itm2, dv2, now)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      await runDocumentPurge(
        { dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000 },
        { workspaceId: wsId, documentId: doc1, ownerId: "purge:fk", deletedBy: usrId },
      )

      const fkErrors = store.writer.readOnly((db) => db.pragma("foreign_key_check") as unknown[])
      expect(fkErrors).toEqual([])

      const checks = store.writer.readOnly((db) => ({
        doc1: db.prepare("select id from document where workspace_id = ? and id = ?").get(wsId, doc1),
        doc2: db.prepare("select id from document where workspace_id = ? and id = ?").get(wsId, doc2),
        itemMatchCount: (db.prepare("select count(*) as c from item_match where workspace_id = ?").get(wsId) as { c: number }).c,
        userViewCount: (db.prepare("select count(*) as c from user_view where workspace_id = ? and item_id = ?").get(wsId, itm1) as { c: number }).c,
        comment: db.prepare("select body, item_version_id from comment where workspace_id = ? and id = ?").get(wsId, cmt1) as { body: string; item_version_id: string | null },
        exportRow: db.prepare("select state, asset_id from export where workspace_id = ? and id = ?").get(wsId, exp1) as { state: string; asset_id: string | null },
        reportVer: db.prepare("select state, pdf_sha256 from report_version where workspace_id = ? and id = ?").get(wsId, rpv1) as { state: string; pdf_sha256: string | null },
      }))
      expect(checks.doc1).toBeUndefined()
      expect(checks.doc2).toBeDefined()
      expect(checks.itemMatchCount).toBe(0)
      expect(checks.userViewCount).toBe(0)
      expect(checks.comment.body).toBe("Keep me")
      expect(checks.comment.item_version_id).toBeNull()
      expect(checks.exportRow.state).toBe("source_deleted")
      expect(checks.exportRow.asset_id).toBeNull()
      expect(checks.reportVer.state).toBe("source_deleted")
      expect(checks.reportVer.pdf_sha256).toBeNull()
    } finally {
      store.close()
    }
  })

  it("AC-36: an extraction_artifact still named by another document's page survives the purge, and the live page still reads it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-fk-shared-art-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const now = clock.now().toISOString()

      const pdf1 = new TextEncoder().encode("%PDF-1.4 shared-art-1")
      const pdf2 = new TextEncoder().encode("%PDF-1.4 shared-art-2")
      const sharedArt = new TextEncoder().encode('{"shared":true}')
      const sha1 = createHash("sha256").update(pdf1).digest("hex")
      const sha2 = createHash("sha256").update(pdf2).digest("hex")
      const artSha = createHash("sha256").update(sharedArt).digest("hex")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), pdf1, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), pdf2, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), sharedArt, { mime: "application/json", maxBytes: 1024 * 1024 })

      const srcId = idGen.next("src")
      const doc1 = idGen.next("doc")
      const dv1 = idGen.next("dv")
      const doc2 = idGen.next("doc")
      const dv2 = idGen.next("dv")
      const sharedArtId = idGen.next("art")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp', ?, 1, ?, 'ok', ?)").run(wsId, sharedArtId, artSha, artSha, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'd1.pdf', 'D1', ?)").run(wsId, doc1, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv1, doc1, sha1, pdf1.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dv1, sharedArtId)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'd2.pdf', 'D2', ?)").run(wsId, doc2, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv2, doc2, sha2, pdf2.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dv2, sharedArtId)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      await runDocumentPurge(
        { dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000 },
        { workspaceId: wsId, documentId: doc1, ownerId: "purge:art", deletedBy: prepared.localUserId },
      )

      const surviving = store.writer.readOnly((db) =>
        db.prepare("select id, blob_sha256 from extraction_artifact where workspace_id = ? and id = ?").get(wsId, sharedArtId),
      ) as { id: string; blob_sha256: string } | undefined
      expect(surviving).toEqual({ id: sharedArtId, blob_sha256: artSha })
      expect(await blobs.exists(scope, artSha)).toBe(true)
    } finally {
      store.close()
    }
  })
})
