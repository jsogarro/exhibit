import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { ID_REGEX, TABLE_PREFIX_MAP } from "../../../core/domain/ids"
import { validateCatalogSchema } from "../../../core/adapters/catalog-sqlite/schema-rules"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"

const ROOT = process.cwd()
const INIT_SQL_PATH = path.join(ROOT, "migrations/0001_init.sql")

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

function openMigratedMemoryDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(":memory:")
  db.pragma("foreign_keys = ON")
  db.exec(readFileSync(INIT_SQL_PATH, "utf8"))
  return db
}

describe("0001 schema rules", () => {
  it("AC-11: each table with an id column has exactly one prefix", () => {
    const db = openMigratedMemoryDb()
    try {
      const tables = db
        .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
        .all() as { name: string }[]

      const tablesWithId: string[] = []
      for (const { name } of tables) {
        const cols = db.pragma(`table_info(${name})`) as { name: string }[]
        if (cols.some((c) => c.name === "id")) {
          tablesWithId.push(name)
        }
      }

      const seenPrefixes = new Set<string>()
      for (const tbl of tablesWithId) {
        const prefix = TABLE_PREFIX_MAP[tbl]
        expect(prefix, `table "${tbl}" has an id column but no Prefix mapping`).toBeDefined()
        expect(seenPrefixes.has(prefix), `duplicate prefix "${prefix}" for table "${tbl}"`).toBe(false)
        seenPrefixes.add(prefix)
      }
    } finally {
      db.close()
    }
  })

  it("AC-11: first start creates the local user and default workspace with prefixed ids", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-firststart-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(17))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const db = new BetterSqlite3(prep.catalogPath, { readonly: true })
      try {
        const users = db.prepare("select id, display_name from app_user").all() as {
          id: string
          display_name: string
        }[]
        const workspaces = db.prepare("select id, slug from workspace").all() as {
          id: string
          slug: string
        }[]
        const marks = db.prepare("select workspace_id, before_seq from audit_prune_mark").all() as {
          workspace_id: string
          before_seq: number
        }[]

        expect(users).toHaveLength(1)
        expect(users[0].id).toMatch(/^usr_[0-9A-HJKMNP-TV-Z]{26}$/)
        expect(users[0].id).toMatch(ID_REGEX)
        expect(workspaces).toHaveLength(1)
        expect(workspaces[0].id).toMatch(/^ws_[0-9A-HJKMNP-TV-Z]{26}$/)
        expect(workspaces[0].id).toMatch(ID_REGEX)
        expect(marks).toEqual([{ workspace_id: workspaces[0].id, before_seq: 0 }])
      } finally {
        db.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-9: tenant tables lead their PK with workspace_id and use composite FKs", () => {
    const db = openMigratedMemoryDb()
    try {
      const violations = validateCatalogSchema(db)
      expect(violations).toEqual([])
    } finally {
      db.close()
    }
  })

  it("AC-9: index_generation has workspace_id and one active generation per (workspace_id, index_name)", () => {
    const db = openMigratedMemoryDb()
    try {
      const cols = db.pragma("table_info(index_generation)") as { name: string }[]
      expect(cols.some((c) => c.name === "workspace_id")).toBe(true)

      const now = "2026-12-24T12:00:00.000Z"
      db.prepare("insert into workspace (id, slug, name, created_at) values (?, ?, ?, ?)").run(
        "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1",
        "ws-a",
        "WS A",
        now,
      )
      db.prepare("insert into workspace (id, slug, name, created_at) values (?, ?, ?, ?)").run(
        "ws_01ARZ3NDEKTSV4RRFFQ69G5FA2",
        "ws-b",
        "WS B",
        now,
      )

      const ins = db.prepare(
        `insert into index_generation (workspace_id, index_name, generation, namespace, state, model_fingerprint, dims, created_at)
         values (?, ?, ?, ?, ?, 'm1', 768, ?)`,
      )
      ins.run("ws_01ARZ3NDEKTSV4RRFFQ69G5FA1", "default", 1, "ns-a-1", "active", now)
      // Another workspace can also have an active generation for the same index_name
      ins.run("ws_01ARZ3NDEKTSV4RRFFQ69G5FA2", "default", 1, "ns-b-1", "active", now)
      // Second active generation in the same workspace for the same index_name is rejected
      expect(() =>
        ins.run("ws_01ARZ3NDEKTSV4RRFFQ69G5FA1", "default", 2, "ns-a-2", "active", now),
      ).toThrow(/UNIQUE/i)
    } finally {
      db.close()
    }
  })

  it("AC-9: a planted table or column that breaks a rule fails", () => {
    // 1. Table missing workspace_id leading PK
    const db1 = openMigratedMemoryDb()
    try {
      db1.exec("create table rogue_table (id text primary key, name text not null);")
      const v1 = validateCatalogSchema(db1)
      expect(v1.some((v) => v.includes("rogue_table"))).toBe(true)
    } finally {
      db1.close()
    }

    // 2. Tenant table with *_id column lacking composite FK
    const db2 = openMigratedMemoryDb()
    try {
      db2.exec(
        "create table rogue_fk (workspace_id text not null, id text not null, document_id text not null, primary key (workspace_id, id));",
      )
      const v2 = validateCatalogSchema(db2)
      expect(v2.some((v) => v.includes("rogue_fk") && v.includes("document_id"))).toBe(true)
    } finally {
      db2.close()
    }

    // 3. Composite FK with on delete set null
    const db3 = openMigratedMemoryDb()
    try {
      db3.exec(`
        create table rogue_setnull (
          workspace_id text not null,
          id text not null,
          document_id text,
          primary key (workspace_id, id),
          foreign key (workspace_id, document_id) references document (workspace_id, id) on delete set null
        );
      `)
      const v3 = validateCatalogSchema(db3)
      expect(v3.some((v) => v.includes("rogue_setnull") && v.toLowerCase().includes("set null"))).toBe(true)
    } finally {
      db3.close()
    }
  })

  it("AC-12: 0001 carries the plan deltas", () => {
    const db = openMigratedMemoryDb()
    try {
      const now = "2026-12-24T12:00:00.000Z"
      const ws = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      const usr1 = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      const usr2 = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA2"

      db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'default', 'Default', ?)").run(ws, now)
      db.prepare("insert into app_user (id, display_name, created_at) values (?, 'Local', ?)").run(usr1, now)

      // Second local user for one corpus is rejected
      expect(() =>
        db.prepare("insert into app_user (id, display_name, created_at) values (?, 'Second', ?)").run(usr2, now),
      ).toThrow(/UNIQUE/i)

      // audit_event has no prev_hash / hash
      const auditCols = (db.pragma("table_info(audit_event)") as { name: string }[]).map((c) => c.name)
      expect(auditCols).not.toContain("prev_hash")
      expect(auditCols).not.toContain("hash")

      // dashboard_version.origin accepts 'revert' and rejects 'restore'
      const dashId = "dash_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      db.prepare("insert into dashboard (workspace_id, id, title, owner_id, created_at) values (?, ?, 'D', ?, ?)").run(
        ws,
        dashId,
        usr1,
        now,
      )
      expect(() =>
        db
          .prepare(
            `insert into dashboard_version (workspace_id, id, dashboard_id, version_no, origin, definition_json, created_at)
             values (?, 'dbv_01ARZ3NDEKTSV4RRFFQ69G5FA1', ?, 1, 'restore', '{}', ?)`,
          )
          .run(ws, dashId, now),
      ).toThrow(/CHECK/i)
      db.prepare(
        `insert into dashboard_version (workspace_id, id, dashboard_id, version_no, origin, definition_json, created_at)
         values (?, 'dbv_01ARZ3NDEKTSV4RRFFQ69G5FA2', ?, 1, 'revert', '{}', ?)`,
      ).run(ws, dashId, now)

      // document_version.manifest_sha256 and extraction_artifact.response_sha256 FK to blob
      const dvFks = db.pragma("foreign_key_list(document_version)") as { table: string; from: string }[]
      expect(dvFks.some((f) => f.table === "blob" && f.from === "manifest_sha256")).toBe(true)
      const artFks = db.pragma("foreign_key_list(extraction_artifact)") as { table: string; from: string }[]
      expect(artFks.some((f) => f.table === "blob" && f.from === "response_sha256")).toBe(true)

      // export.state accepts 'source_deleted'
      db.prepare(
        `insert into export (workspace_id, id, subject_type, subject_id, format, state, created_by, created_at)
         values (?, 'exp_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'item', 'itm_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'csv', 'source_deleted', ?, ?)`,
      ).run(ws, usr1, now)

      // report_version.state exists and accepts 'source_deleted'
      const rptId = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      db.prepare("insert into report (workspace_id, id, title, owner_id, created_at) values (?, ?, 'R', ?, ?)").run(
        ws,
        rptId,
        usr1,
        now,
      )
      db.prepare(
        `insert into report_version (workspace_id, id, report_id, version_no, spec_json, state, created_at)
         values (?, 'rpv_01ARZ3NDEKTSV4RRFFQ69G5FA1', ?, 1, '{}', 'source_deleted', ?)`,
      ).run(ws, rptId, now)

      // v1.x tables not in 0001
      const tableNames = (
        db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
      ).map((r) => r.name)
      for (const excluded of ["session", "oidc_identity", "share_link", "channel", "delivery", "audit_anchor", "api_key", "s3_object_state"]) {
        expect(tableNames).not.toContain(excluded)
      }
      const colCols = (db.pragma("table_info(collection)") as { name: string }[]).map((c) => c.name)
      expect(colCols).not.toContain("visibility")
    } finally {
      db.close()
    }
  })
})
