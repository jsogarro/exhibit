import { readFileSync } from "node:fs"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

const INIT_SQL_PATH = path.join(process.cwd(), "migrations/0001_init.sql")

describe("Appendix A probes T1-T15 on 0001_init.sql", () => {
  it("AC-9: Appendix A probes T1-T15 pass under foreign_keys=on", () => {
    const db = new BetterSqlite3(":memory:")
    db.pragma("foreign_keys = ON")
    db.exec(readFileSync(INIT_SQL_PATH, "utf8"))

    try {
      const now = "2026-12-24T12:00:00.000Z"
      const wsA = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      const wsB = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA2"
      const usr = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      const sha = "a".repeat(64)

      db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'a', 'A', ?)").run(wsA, now)
      db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'b', 'B', ?)").run(wsB, now)
      db.prepare("insert into app_user (id, display_name, created_at) values (?, 'Owner', ?)").run(usr, now)
      db.prepare("insert into audit_prune_mark (workspace_id, before_seq) values (?, 0)").run(wsA)
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'k', ?)").run(wsA, sha, now)
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'k', ?)").run(wsB, sha, now)
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, 'src_A', 'upload', 'S', '{}', ?)").run(wsA, now)
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, 'src_B', 'upload', 'S', '{}', ?)").run(wsB, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, 'doc_A', 'src_A', 'a.pdf', 'A', ?)").run(wsA, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, 'doc_B', 'src_B', 'b.pdf', 'B', ?)").run(wsB, now)

      // T1: version in workspace B pointing at document in workspace A -> rejected
      expect(() =>
        db
          .prepare(
            `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at)
             values (?, 'dv_cross', 'doc_A', 1, ?, 10, 'staged', ?)`,
          )
          .run(wsB, sha, now),
      ).toThrow(/FOREIGN KEY/i)

      // T3: second published version of one document -> rejected
      db.prepare(
        `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at)
         values (?, 'dv_A1', 'doc_A', 1, ?, 10, 'published', ?)`,
      ).run(wsA, sha, now)
      const sha2 = "b".repeat(64)
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'k2', ?)").run(wsA, sha2, now)
      expect(() =>
        db
          .prepare(
            `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at)
             values (?, 'dv_A2', 'doc_A', 2, ?, 10, 'published', ?)`,
          )
          .run(wsA, sha2, now),
      ).toThrow(/UNIQUE/i)

      // T4: document.published_version_id pointing at another workspace's version -> rejected
      db.prepare(
        `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at)
         values (?, 'dv_B1', 'doc_B', 1, ?, 10, 'published', ?)`,
      ).run(wsB, sha, now)
      expect(() =>
        db.prepare("update document set published_version_id = 'dv_B1' where workspace_id = ? and id = 'doc_A'").run(wsA),
      ).toThrow(/FOREIGN KEY/i)

      // T5: duplicate (workspace, type, idempotency_key) job -> insert or ignore is no-op
      db.prepare(
        `insert into job (workspace_id, id, type, state, priority, run_after, idempotency_key, payload_json, created_at, updated_at)
         values (?, 'job_1', 'ingest', 'queued', 0, ?, 'k1', '{}', ?, ?)`,
      ).run(wsA, now, now, now)
      db.prepare(
        `insert or ignore into job (workspace_id, id, type, state, priority, run_after, idempotency_key, payload_json, created_at, updated_at)
         values (?, 'job_2', 'ingest', 'queued', 0, ?, 'k1', '{}', ?, ?)`,
      ).run(wsA, now, now, now)
      expect(db.prepare("select count(*) as c from job where workspace_id = ?").get(wsA)).toEqual({ c: 1 })

      // T6: atomic claim UPDATE ... RETURNING
      const claimed = db
        .prepare(
          `update job set state = 'leased', lease_owner = 'w1', lease_expires_at = ?, attempts = attempts + 1
           where (workspace_id, id) = (
             select workspace_id, id from job where state = 'queued' and run_after <= ? order by priority desc, run_after, id limit 1
           ) returning id, state, attempts`,
        )
        .get(now, now) as { id: string; state: string; attempts: number }
      expect(claimed).toEqual({ id: "job_1", state: "leased", attempts: 1 })

      // T8: update/delete on audit_event aborted by trigger
      db.prepare(
        `insert into audit_event (workspace_id, seq, id, at, actor_type, action, outcome, details_json)
         values (?, 1, 'aud_1', ?, 'system', 'x', 'ok', '{}')`,
      ).run(wsA, now)
      expect(() => db.prepare("update audit_event set action = 'y' where workspace_id = ? and seq = 1").run(wsA)).toThrow()
      expect(() => db.prepare("delete from audit_event where workspace_id = ? and seq = 1").run(wsA)).toThrow()

      // T9: collection member with two targets / duplicate item rejected
      db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, 'dv_A1', 1, 'ok')").run(wsA)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, 'itm_1', 'doc_A', 'chart', ?)").run(wsA, now)
      db.prepare(
        `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
         values (?, 'itv_1', 'itm_1', 'dv_A1', 1, 1, 'chart', 'C1', 1, 'S', 'T', 'vlm', 'live', ?)`,
      ).run(wsA, now)
      db.prepare("insert into collection (workspace_id, id, name, owner_id, created_at, updated_at) values (?, 'col_1', 'Col', ?, ?, ?)").run(wsA, usr, now, now)
      db.prepare("insert into report (workspace_id, id, title, owner_id, created_at) values (?, 'rpt_1', 'R', ?, ?)").run(wsA, usr, now)
      expect(() =>
        db
          .prepare(
            `insert into collection_member (workspace_id, collection_id, id, member_type, item_id, report_id, position, added_by, added_at)
             values (?, 'col_1', 'cmb_bad', 'item', 'itm_1', 'rpt_1', 1, ?, ?)`,
          )
          .run(wsA, usr, now),
      ).toThrow(/CHECK/i)
      db.prepare(
        `insert into collection_member (workspace_id, collection_id, id, member_type, item_id, position, added_by, added_at)
         values (?, 'col_1', 'cmb_1', 'item', 'itm_1', 1, ?, ?)`,
      ).run(wsA, usr, now)
      expect(() =>
        db
          .prepare(
            `insert into collection_member (workspace_id, collection_id, id, member_type, item_id, position, added_by, added_at)
             values (?, 'col_1', 'cmb_2', 'item', 'itm_1', 2, ?, ?)`,
          )
          .run(wsA, usr, now),
      ).toThrow(/UNIQUE/i)

      // T10: stitched_observation view over two editions
      db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, 'pub_1', 'P', 'p')").run(wsA)
      db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, 'pser_1', 'pub_1', 'PS', 'ps')").run(wsA)
      db.prepare("insert into edition (workspace_id, id, series_id, label, period_date) values (?, 'edn_1', 'pser_1', '2025', '2025-12-31')").run(wsA)
      db.prepare("insert into edition (workspace_id, id, series_id, label, period_date) values (?, 'edn_2', 'pser_1', '2026', '2026-12-31')").run(wsA)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, 'itm_2', 'doc_A', 'chart', ?)").run(wsA, now)
      db.prepare(
        `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
         values (?, 'itv_2', 'itm_2', 'dv_A1', 1, 2, 'chart', 'C2', 1, 'S', 'T', 'vlm', 'live', ?)`,
      ).run(wsA, now)
      db.prepare("insert into chart (workspace_id, item_version_id, chart_type, extraction_method) values (?, 'itv_1', 'line', 'vlm')").run(wsA)
      db.prepare("insert into chart (workspace_id, item_version_id, chart_type, extraction_method) values (?, 'itv_2', 'line', 'vlm')").run(wsA)
      db.prepare("insert into chart_axis (workspace_id, item_version_id, axis_id, role, scale) values (?, 'itv_1', 'y', 'y_left', 'linear')").run(wsA)
      db.prepare("insert into chart_axis (workspace_id, item_version_id, axis_id, role, scale) values (?, 'itv_2', 'y', 'y_left', 'linear')").run(wsA)
      db.prepare("insert into series (workspace_id, id, item_version_id, ordinal, name, axis_id, mark) values (?, 'ser_1', 'itv_1', 1, 'Rev', 'y', 'line')").run(wsA)
      db.prepare("insert into series (workspace_id, id, item_version_id, ordinal, name, axis_id, mark) values (?, 'ser_2', 'itv_2', 1, 'Rev', 'y', 'line')").run(wsA)
      db.prepare("insert into observation (workspace_id, series_id, x_ord, x_label, x_time, y_num, status) values (?, 'ser_1', 1, '2024', '2024', 100, 'labelled')").run(wsA)
      db.prepare("insert into observation (workspace_id, series_id, x_ord, x_label, x_time, y_num, status) values (?, 'ser_2', 1, '2024', '2024', 102, 'labelled')").run(wsA)
      db.prepare("insert into chart_family (workspace_id, id, title, kind, created_by, created_at) values (?, 'fam_1', 'F1', 'chart', 'auto', ?)").run(wsA, now)
      db.prepare("insert into series_lineage (workspace_id, id, family_id, label) values (?, 'lin_1', 'fam_1', 'Rev')").run(wsA)
      db.prepare("insert into series_lineage_member (workspace_id, lineage_id, series_id, edition_id, score, status) values (?, 'lin_1', 'ser_1', 'edn_1', 0.99, 'auto')").run(wsA)
      db.prepare("insert into series_lineage_member (workspace_id, lineage_id, series_id, edition_id, score, status) values (?, 'lin_1', 'ser_2', 'edn_2', 0.99, 'auto')").run(wsA)

      const stitched = db
        .prepare("select edition_id, y_num, vintage_rank from stitched_observation where workspace_id = ? and lineage_id = 'lin_1' order by vintage_rank")
        .all(wsA) as { edition_id: string; y_num: number; vintage_rank: number }[]
      expect(stitched).toEqual([
        { edition_id: "edn_2", y_num: 102, vintage_rank: 1 },
        { edition_id: "edn_1", y_num: 100, vintage_rank: 2 },
      ])

      // T11: same item in two active families -> rejected
      db.prepare("insert into chart_family (workspace_id, id, title, kind, created_by, created_at) values (?, 'fam_2', 'F2', 'chart', 'auto', ?)").run(wsA, now)
      db.prepare("insert into chart_family_member (workspace_id, family_id, item_id, score, method, status) values (?, 'fam_1', 'itm_1', 0.9, 'm', 'auto')").run(wsA)
      expect(() =>
        db.prepare("insert into chart_family_member (workspace_id, family_id, item_id, score, method, status) values (?, 'fam_2', 'itm_1', 0.9, 'm', 'confirmed')").run(wsA),
      ).toThrow(/UNIQUE/i)

      // T12: invalid JSON in json_valid column -> rejected
      expect(() =>
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, 'src_badjson', 'upload', 'S', '{bad', ?)").run(wsA, now),
      ).toThrow(/CHECK/i)

      // T13: foreign_key_check empty
      expect(db.pragma("foreign_key_check")).toEqual([])

      // T14: tables without workspace_id in PK are exactly the five allowlisted
      const noWsTables = (
        db
          .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
          .all() as { name: string }[]
      )
        .filter(({ name }) => {
          const cols = db.pragma(`table_info(${name})`) as { name: string; pk: number }[]
          return !cols.some((c) => c.name === "workspace_id" && c.pk === 1)
        })
        .map((r) => r.name)
      expect(noWsTables).toEqual(["app_user", "corpus", "lease", "schema_migrations", "workspace"])

      // T15: second live version of one item -> rejected
      expect(() =>
        db
          .prepare(
            `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
             values (?, 'itv_dup_live', 'itm_1', 'dv_A1', 1, 3, 'chart', 'C3', 1, 'S', 'T', 'vlm', 'live', ?)`,
          )
          .run(wsA, now),
      ).toThrow(/UNIQUE/i)
    } finally {
      db.close()
    }
  })
})
