import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { dumpSchemaSnapshot, runMigrations } from "../../../core/adapters/catalog-sqlite/migrations"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { validateCatalogSchema } from "../../../core/adapters/catalog-sqlite/schema-rules"
import { BLOB_REF_COLUMNS, EXEMPT_BLOB_HASH_COLUMNS } from "../../../core/application/blobs/gc"
import {
  BLOB_KIND_INVENTORY,
  TABLE_INVENTORY,
  validatePurgeInventorySchema,
} from "../../../core/application/deletion/inventory"
import { TABLE_PREFIX_MAP } from "../../../core/domain/ids"

const ROOT = process.cwd()
const MIGRATIONS_DIR = path.join(ROOT, "migrations")
const SNAPSHOT_PATH = path.join(MIGRATIONS_DIR, "schema.snapshot.sql")

function seedPopulatedV2Db(dbPath: string, now: string): {
  readonly ws: string
  readonly usr: string
  readonly doc: string
  readonly dv: string
  readonly ask: string
} {
  const ws = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1"
  const usr = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA1"
  const src = "src_01ARZ3NDEKTSV4RRFFQ69G5FA1"
  const doc = "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1"
  const dv = "dv_01ARZ3NDEKTSV4RRFFQ69G5FA1"
  const ask = "ask_01ARZ3NDEKTSV4RRFFQ69G5FA1"
  const pdfSha = "a".repeat(64)

  const db = new BetterSqlite3(dbPath)
  try {
    db.pragma("foreign_keys = ON")
    db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'default', 'Default', ?)").run(ws, now)
    db.prepare("insert into app_user (id, display_name, created_at) values (?, 'Local', ?)").run(usr, now)
    db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 100, 'application/pdf', ?, ?)").run(ws, pdfSha, pdfSha, now)
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(ws, src, now)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'report.pdf', 'Q4 Report', ?)").run(ws, doc, src, now)
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at)
       values (?, ?, ?, 1, ?, 100, 1, 'published', ?, ?)`,
    ).run(ws, dv, doc, pdfSha, now, now)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv, ws, doc)
    db.prepare(
      `insert into ask (workspace_id, id, created_by, principal_json, question, state, released_json, created_at)
       values (?, ?, ?, '{}', 'Legacy standalone question?', 'completed', null, ?)`,
    ).run(ws, ask, usr, now)
  } finally {
    db.close()
  }
  return { ws, usr, doc, dv, ask }
}

describe("C2 additive conversation migration (0003)", () => {
  it("applies cleanly on a fresh database, matches schema snapshot, and satisfies all schema, prefix, and inventory rules", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-c2-mig-fresh-"))
    try {
      const dbPath = path.join(tmp, "catalog.db")
      const clock = { now: () => new Date("2027-01-01T00:00:00.000Z") }
      const result = runMigrations({ dbPath, migrationsDir: MIGRATIONS_DIR, clock, buildMode: "test" })
      expect(result.schemaVersion).toBe(4)
      expect(result.applied).toContain("0003")
      expect(result.applied).toContain("0004")

      const db = new BetterSqlite3(dbPath, { readonly: true })
      try {
        expect(dumpSchemaSnapshot(db)).toBe(readFileSync(SNAPSHOT_PATH, "utf8"))
        expect(validateCatalogSchema(db)).toEqual([])
        expect(db.pragma("foreign_key_check")).toEqual([])

        const tables = (
          db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as { name: string }[]
        ).map((r) => r.name)
        for (const required of ["conversation", "conversation_source", "conversation_turn", "conversation_dispatch", "usage_quarantine"]) {
          expect(tables).toContain(required)
          expect(required in TABLE_INVENTORY).toBe(true)
        }
        for (const tbl of ["conversation", "conversation_turn", "conversation_dispatch"]) {
          expect(TABLE_PREFIX_MAP[tbl]).toBeDefined()
        }

        const combinedSql = ["0001_init.sql", "0002_collection_slots.sql", "0003_conversations.sql", "0004_usage_quarantine.sql"]
          .map((f) => readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"))
          .join("\n")
        const inv = validatePurgeInventorySchema({
          sql: combinedSql,
          tableInventory: TABLE_INVENTORY,
          blobKindInventory: BLOB_KIND_INVENTORY,
          blobRefColumns: BLOB_REF_COLUMNS,
          exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
        })
        expect(inv.ok, inv.errors.join("\n")).toBe(true)
      } finally {
        db.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("migrates a populated 0002 database, preserves standalone asks, enforces active-turn uniqueness, survives restart/rebuild, and supports backup rollback", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-c2-mig-pop-"))
    const migV2Dir = path.join(tmp, "mig-v2")
    const migV3Dir = path.join(tmp, "mig-v3")
    const dataRoot = path.join(tmp, "data")
    const backupDir = path.join(tmp, "backups")
    mkdirSync(migV2Dir, { recursive: true })
    mkdirSync(migV3Dir, { recursive: true })
    mkdirSync(dataRoot, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migV2Dir, "0001_init.sql"))
      copyFileSync(path.join(MIGRATIONS_DIR, "0002_collection_slots.sql"), path.join(migV2Dir, "0002_collection_slots.sql"))
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migV3Dir, "0001_init.sql"))
      copyFileSync(path.join(MIGRATIONS_DIR, "0002_collection_slots.sql"), path.join(migV3Dir, "0002_collection_slots.sql"))
      copyFileSync(path.join(MIGRATIONS_DIR, "0003_conversations.sql"), path.join(migV3Dir, "0003_conversations.sql"))
      const dbPath = path.join(dataRoot, "catalog.db")
      const clock = { now: () => new Date("2027-01-01T00:00:00.000Z") }
      const now = clock.now().toISOString()

      // 1. Seed a populated v0002 database
      const v2Res = runMigrations({ dbPath, migrationsDir: migV2Dir, backupDir, clock, buildMode: "test" })
      expect(v2Res.schemaVersion).toBe(2)
      const seeded = seedPopulatedV2Db(dbPath, now)

      // 2. Upgrade to v0003 with pre-migrate backup (explicit v0003 fixture dir preserves 0002->0003 oracle)
      const v3Res = runMigrations({ dbPath, migrationsDir: migV3Dir, backupDir, clock, buildMode: "test" })
      expect(v3Res.schemaVersion).toBe(3)
      expect(v3Res.applied).toEqual(["0003"])
      expect(v3Res.backupPath).toBeTruthy()
      const backups = readdirSync(backupDir).filter((f) => f.startsWith("pre-migrate-0002-to-0003-"))
      expect(backups).toHaveLength(1)

      // 3. Verify existing standalone ask readable + insert conversation + verify active-turn exclusion
      const db = new BetterSqlite3(dbPath)
      try {
        db.pragma("foreign_keys = ON")
        const standaloneAsk = db.prepare("select id, question, state from ask where workspace_id = ? and id = ?").get(seeded.ws, seeded.ask) as {
          id: string
          question: string
          state: string
        }
        expect(standaloneAsk).toEqual({ id: seeded.ask, question: "Legacy standalone question?", state: "completed" })

        const cnvId = "cnv_01ARZ3NDEKTSV4RRFFQ69G5FA1"
        const ask1 = "ask_01ARZ3NDEKTSV4RRFFQ69G5FA2"
        const ask2 = "ask_01ARZ3NDEKTSV4RRFFQ69G5FA3"
        const job1 = "job_01ARZ3NDEKTSV4RRFFQ69G5FA2"
        const job2 = "job_01ARZ3NDEKTSV4RRFFQ69G5FA3"
        db.prepare(
          `insert into conversation (workspace_id, id, owner_id, title, scope_fingerprint, source_count, created_at, updated_at)
           values (?, ?, ?, 'Inflation Thread', 'fp1', 1, ?, ?)`,
        ).run(seeded.ws, cnvId, seeded.usr, now, now)
        db.prepare(
          `insert into conversation_source (workspace_id, conversation_id, document_id, document_version_id, version_no, pdf_digest, manifest_digest, content_revision, pinned_at)
           values (?, ?, ?, ?, 1, ?, null, 'rev1', ?)`,
        ).run(seeded.ws, cnvId, seeded.doc, seeded.dv, "a".repeat(64), now)
        for (const [aid, jid] of [[ask1, job1], [ask2, job2]]) {
          db.prepare("insert into ask (workspace_id, id, created_by, principal_json, question, state, created_at) values (?, ?, ?, '{}', 'Q?', 'queued', ?)").run(seeded.ws, aid, seeded.usr, now)
          db.prepare("insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ask.run', 'queued', ?, 1, ?, '{}', ?, ?)").run(seeded.ws, jid, now, aid, now, now)
        }
        db.prepare(
          `insert into conversation_turn (workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id, destination_fingerprint, route_table_version, created_at)
           values (?, 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA1', ?, ?, 1, 'Q1?', 'queued', ?, ?, 'dest1', 'tv1', ?)`,
        ).run(seeded.ws, cnvId, seeded.usr, ask1, job1, now)
        // Second active turn on the same conversation MUST fail partial unique index
        expect(() =>
          db.prepare(
            `insert into conversation_turn (workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id, destination_fingerprint, route_table_version, created_at)
             values (?, 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA2', ?, ?, 2, 'Q2?', 'running', ?, ?, 'dest1', 'tv1', ?)`,
          ).run(seeded.ws, cnvId, seeded.usr, ask2, job2, now),
        ).toThrow(/UNIQUE/i)
        // Once turn 1 terminalizes, turn 2 succeeds
        db.prepare("update conversation_turn set state = 'failed', finished_at = ? where workspace_id = ? and id = 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA1'").run(now, seeded.ws)
        db.prepare(
          `insert into conversation_turn (workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id, retry_of_turn_id, destination_fingerprint, route_table_version, created_at)
           values (?, 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA2', ?, ?, 2, 'Q2?', 'queued', ?, ?, 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'dest1', 'tv1', ?)`,
        ).run(seeded.ws, cnvId, seeded.usr, ask2, job2, now)
        expect(db.pragma("foreign_key_check")).toEqual([])
      } finally {
        db.close()
      }

      // 4. Restart & rebuild verification at v0003 (idempotent prepareDataRoot + catalog verify)
      const prep = await prepareDataRoot(dataRoot, { migrationsDir: migV3Dir, backupDir, clock, buildMode: "test" })
      expect(prep.corpus.schemaVersion).toBe(3)
      const files = createSqliteCatalogFiles()
      const verifyV3 = await files.verify(dbPath)
      expect(verifyV3.ok).toBe(true)

      // 4b. Upgrade 0003->0004 with backfill from existing quarantined non-settled dispatch (and skip settled)
      const dbPreV4 = new BetterSqlite3(dbPath)
      try {
        dbPreV4.pragma("foreign_keys = ON")
        dbPreV4.prepare(
          `insert into usage_reservation (workspace_id, id, job_id, user_id, api_key_id, task, micros, state, created_at, expires_at)
           values (?, 'rsv_01ARZ3NDEKTSV4RRFFQ69G5Q01', 'job_01ARZ3NDEKTSV4RRFFQ69G5FA2', ?, 'key_01ARZ3NDEKTSV4RRFFQ69G5K01', 'answer.plan', 50000, 'held', ?, ?),
                  (?, 'rsv_01ARZ3NDEKTSV4RRFFQ69G5S02', 'job_01ARZ3NDEKTSV4RRFFQ69G5FA3', ?, null, 'answer.plan', 40000, 'settled', ?, ?)`,
        ).run(seeded.ws, seeded.usr, now, now, seeded.ws, seeded.usr, now, now)
        dbPreV4.prepare(
          `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at, finished_at)
           values (?, 'dsp_01ARZ3NDEKTSV4RRFFQ69G5Q01', 'cnv_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'ask_01ARZ3NDEKTSV4RRFFQ69G5FA2', 'job_01ARZ3NDEKTSV4RRFFQ69G5FA2', 'rsv_01ARZ3NDEKTSV4RRFFQ69G5Q01', 'answer.plan', 1, 50000, 'quarantined', ?, ?),
                  (?, 'dsp_01ARZ3NDEKTSV4RRFFQ69G5S02', 'cnv_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'trn_01ARZ3NDEKTSV4RRFFQ69G5FA2', 'ask_01ARZ3NDEKTSV4RRFFQ69G5FA3', 'job_01ARZ3NDEKTSV4RRFFQ69G5FA3', 'rsv_01ARZ3NDEKTSV4RRFFQ69G5S02', 'answer.plan', 1, 40000, 'quarantined', ?, ?)`,
        ).run(seeded.ws, now, now, seeded.ws, now, now)
      } finally {
        dbPreV4.close()
      }
      const v4Res = runMigrations({ dbPath, migrationsDir: MIGRATIONS_DIR, backupDir, clock, buildMode: "test" })
      expect(v4Res.schemaVersion).toBe(4)
      expect(v4Res.applied).toEqual(["0004"])
      expect(v4Res.backupPath).toBeTruthy()
      const dbV4 = new BetterSqlite3(dbPath, { readonly: true })
      try {
        expect(dbV4.pragma("foreign_key_check")).toEqual([])
        const backfilled = dbV4
          .prepare("select reservation_id, conversation_id, job_id, user_id, api_key_id, micros, state, created_at from usage_quarantine where workspace_id = ?")
          .all(seeded.ws)
        expect(backfilled).toEqual([
          {
            reservation_id: "rsv_01ARZ3NDEKTSV4RRFFQ69G5Q01",
            conversation_id: "cnv_01ARZ3NDEKTSV4RRFFQ69G5FA1",
            job_id: "job_01ARZ3NDEKTSV4RRFFQ69G5FA2",
            user_id: seeded.usr,
            api_key_id: "key_01ARZ3NDEKTSV4RRFFQ69G5K01",
            micros: 50_000,
            state: "quarantined",
            created_at: now,
          },
        ])
        expect(
          dbV4.prepare("select state from usage_reservation where workspace_id = ? and id = 'rsv_01ARZ3NDEKTSV4RRFFQ69G5Q01'").get(seeded.ws),
        ).toEqual({ state: "released" })
      } finally {
        dbV4.close()
      }
      const prepV4 = await prepareDataRoot(dataRoot, { migrationsDir: MIGRATIONS_DIR, backupDir, clock, buildMode: "test" })
      expect(prepV4.corpus.schemaVersion).toBe(4)
      expect((await files.verify(dbPath)).ok).toBe(true)

      // 5. Rollback using the pre-migrate backup copy
      const rollbackPath = path.join(tmp, "rolled-back.db")
      copyFileSync(v3Res.backupPath as string, rollbackPath)
      const verifyBackup = await files.verify(rollbackPath)
      expect(verifyBackup.ok).toBe(true)
      const rbDb = new BetterSqlite3(rollbackPath, { readonly: true })
      try {
        expect(Number(rbDb.pragma("user_version", { simple: true }))).toBe(2)
        expect(rbDb.prepare("select name from sqlite_master where type = 'table' and name = 'conversation'").get()).toBeUndefined()
        expect(rbDb.prepare("select question from ask where workspace_id = ? and id = ?").get(seeded.ws, seeded.ask)).toEqual({
          question: "Legacy standalone question?",
        })
      } finally {
        rbDb.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
