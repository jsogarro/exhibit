import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import {
  dumpSchemaSnapshot,
  MigrationChecksumError,
  MigrationDowngradeError,
  MigrationForeignKeyError,
  MigrationNextRefusedError,
  runMigrations,
} from "../../../core/adapters/catalog-sqlite/migrations"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"

const ROOT = process.cwd()
const MIGRATIONS_DIR = path.join(ROOT, "migrations")
const SNAPSHOT_PATH = path.join(MIGRATIONS_DIR, "schema.snapshot.sql")

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function spawnPrepareProcess(params: {
  readonly tsxBin: string
  readonly workerCode: string
  readonly dataRoot: string
  readonly migDir: string
  readonly backupDir: string
}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const p = spawn(
      params.tsxBin,
      ["-e", params.workerCode, params.dataRoot, params.migDir, params.backupDir],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    )
    let errOut = ""
    p.stderr.on("data", (d: Buffer) => {
      errOut += d.toString("utf8")
    })
    p.on("error", reject)
    p.on("exit", (code) => {
      if (code === 0) {
        resolve(0)
      } else {
        reject(new Error(`child failed (${String(code)}): ${errOut}`))
      }
    })
  })
}

describe("catalog migrations", () => {
  it("AC-12: migrations from empty equal the committed schema snapshot", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-snap-"))
    try {
      const dbPath = path.join(tmp, "catalog.db")
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      runMigrations({ dbPath, migrationsDir: MIGRATIONS_DIR, clock, buildMode: "test" })

      const db = new BetterSqlite3(dbPath, { readonly: true })
      try {
        const actual = dumpSchemaSnapshot(db)
        const expected = readFileSync(SNAPSHOT_PATH, "utf8")
        expect(actual).toBe(expected)
      } finally {
        db.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: a released fixture database migrates with rows preserved and a pre-migrate backup", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-fx-"))
    const migDir = path.join(tmp, "migrations")
    const backupDir = path.join(tmp, "backups")
    mkdirSync(migDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))
      const dbPath = path.join(tmp, "catalog.db")
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }

      runMigrations({ dbPath, migrationsDir: migDir, backupDir, clock, buildMode: "test" })
      const seedDb = new BetterSqlite3(dbPath)
      const now = clock.now().toISOString()
      const ws = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      seedDb.pragma("foreign_keys = ON")
      seedDb.prepare("insert into workspace (id, slug, name, created_at) values (?, 'default', 'Default', ?)").run(ws, now)
      seedDb
        .prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, 'src_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'upload', 'S', '{}', ?)")
        .run(ws, now)
      seedDb
        .prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'src_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'a.pdf', 'Keep Me', ?)")
        .run(ws, now)
      seedDb.close()

      // Plant 0002 that rebuilds `source` (which has composite-FK child `document`)
      const rebuildSql = [
        "-- REBUILD_TABLES",
        "create table source_new (",
        "  workspace_id text not null references workspace (id),",
        "  id text not null,",
        "  kind text not null check (kind in ('upload', 'local_folder', 's3_prefix')),",
        "  name text not null,",
        "  config_json text not null check (json_valid(config_json)),",
        "  state text not null default 'active' check (state in ('active', 'paused', 'error')),",
        "  last_sync_at text,",
        "  last_error text,",
        "  created_by text references app_user (id),",
        "  created_at text not null,",
        "  notes text,",
        "  primary key (workspace_id, id)",
        ");",
        "insert into source_new (workspace_id, id, kind, name, config_json, state, last_sync_at, last_error, created_by, created_at)",
        "  select workspace_id, id, kind, name, config_json, state, last_sync_at, last_error, created_by, created_at from source;",
        "drop table source;",
        "alter table source_new rename to source;",
      ].join("\n")
      writeFileSync(path.join(migDir, "0002_rebuild_source.sql"), rebuildSql, "utf8")

      runMigrations({ dbPath, migrationsDir: migDir, backupDir, clock, buildMode: "test" })

      const checkDb = new BetterSqlite3(dbPath, { readonly: true })
      try {
        const doc = checkDb.prepare("select title from document").get() as { title: string }
        expect(doc.title).toBe("Keep Me")
        expect(checkDb.pragma("foreign_key_check")).toEqual([])
      } finally {
        checkDb.close()
      }

      const backups = readdirSync(backupDir).filter((f) => f.startsWith("pre-migrate-"))
      expect(backups.length).toBe(1)

      // Now test a planted rebuild that leaves an orphan child row -> must fail before commit!
      const badRebuildSql = [
        "-- REBUILD_TABLES",
        "delete from source;",
      ].join("\n")
      writeFileSync(path.join(migDir, "0003_orphan_rebuild.sql"), badRebuildSql, "utf8")
      expect(() =>
        runMigrations({ dbPath, migrationsDir: migDir, backupDir, clock, buildMode: "test" }),
      ).toThrow(MigrationForeignKeyError)

      // Source row is still intact after rollback
      const verifyDb = new BetterSqlite3(dbPath, { readonly: true })
      try {
        expect(verifyDb.prepare("select count(*) as c from source").get()).toEqual({ c: 1 })
      } finally {
        verifyDb.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: a newer database or a tampered checksum refuses to start", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-err-"))
    const migDir = path.join(tmp, "migrations")
    mkdirSync(migDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))
      const dbPath = path.join(tmp, "catalog.db")
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }

      runMigrations({ dbPath, migrationsDir: migDir, clock, buildMode: "test" })

      // 1. Tampered checksum
      const origContent = readFileSync(path.join(migDir, "0001_init.sql"), "utf8")
      writeFileSync(path.join(migDir, "0001_init.sql"), `${origContent}\n-- tampered\n`, "utf8")
      expect(() => runMigrations({ dbPath, migrationsDir: migDir, clock, buildMode: "test" })).toThrow(
        MigrationChecksumError,
      )
      writeFileSync(path.join(migDir, "0001_init.sql"), origContent, "utf8")

      // 2. Newer database version (downgrade refusal)
      const db = new BetterSqlite3(dbPath)
      db.prepare(
        "insert into schema_migrations (version, name, checksum, applied_at, app_version) values ('0009', '0009_future.sql', 'abc', ?, '0.9.0')",
      ).run(clock.now().toISOString())
      db.close()

      expect(() => runMigrations({ dbPath, migrationsDir: migDir, clock, buildMode: "test" })).toThrow(
        MigrationDowngradeError,
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: a failing migration rolls back and keeps the backup", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-fail-"))
    const migDir = path.join(tmp, "migrations")
    const backupDir = path.join(tmp, "backups")
    mkdirSync(migDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))
      const dbPath = path.join(tmp, "catalog.db")
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }

      runMigrations({ dbPath, migrationsDir: migDir, backupDir, clock, buildMode: "test" })
      const snapBefore = dumpSchemaSnapshot(new BetterSqlite3(dbPath, { readonly: true }))

      writeFileSync(
        path.join(migDir, "0002_bad.sql"),
        "create table temp_bad (workspace_id text not null, id text not null, primary key (workspace_id, id));\nSELECT * FROM nonexistent_table_boom;\n",
      )

      expect(() => runMigrations({ dbPath, migrationsDir: migDir, backupDir, clock, buildMode: "test" })).toThrow()

      const db = new BetterSqlite3(dbPath, { readonly: true })
      try {
        expect(dumpSchemaSnapshot(db)).toBe(snapBefore)
      } finally {
        db.close()
      }
      const backups = readdirSync(backupDir).filter((f) => f.startsWith("pre-migrate-"))
      expect(backups.length).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: two processes opening an empty root, and a root needing a migration, produce one user, one workspace and one pre-migrate backup", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-race-"))
    const dataRoot = path.join(tmp, "data")
    const migDir = path.join(tmp, "migrations")
    const backupDir = path.join(tmp, "backups")
    mkdirSync(migDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))

      const tsxBin = path.join(ROOT, "node_modules", ".bin", "tsx")
      const workerCode = `
        import { prepareDataRoot } from "./core/adapters/catalog-sqlite/prepare";
        const [dataRoot, migrationsDir, backupDir] = process.argv.slice(1);
        prepareDataRoot(dataRoot, { migrationsDir, backupDir, buildMode: "test" }).catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `

      const runTwo = async () => {
        const opts = { tsxBin, workerCode, dataRoot, migDir, backupDir }
        await Promise.all([spawnPrepareProcess(opts), spawnPrepareProcess(opts)])
      }

      // 1. Two processes opening an empty root
      await runTwo()
      const dbPath = path.join(dataRoot, "catalog.db")
      let db = new BetterSqlite3(dbPath, { readonly: true })
      expect(db.prepare("select count(*) as c from app_user").get()).toEqual({ c: 1 })
      expect(db.prepare("select count(*) as c from workspace").get()).toEqual({ c: 1 })
      db.close()

      // 2. Two processes opening a root needing a migration
      writeFileSync(
        path.join(migDir, "0002_noop_note.sql"),
        "create table mig_race_check (workspace_id text not null references workspace(id), id text not null, primary key (workspace_id, id));\n",
      )
      await runTwo()

      db = new BetterSqlite3(dbPath, { readonly: true })
      expect(db.prepare("select count(*) as c from app_user").get()).toEqual({ c: 1 })
      expect(db.prepare("select count(*) as c from workspace").get()).toEqual({ c: 1 })
      expect(db.prepare("select count(*) as c from schema_migrations where version = '0002'").get()).toEqual({ c: 1 })
      db.close()

      const backups = readdirSync(backupDir).filter((f) => f.startsWith("pre-migrate-"))
      expect(backups.length).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: the pre-migrate snapshot completes while another connection commits every 5 ms", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-vac-"))
    const migDir = path.join(tmp, "migrations")
    const backupDir = path.join(tmp, "backups")
    mkdirSync(migDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))
      const dbPath = path.join(tmp, "catalog.db")
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      runMigrations({ dbPath, migrationsDir: migDir, backupDir, clock, buildMode: "test" })

      const writerDb = new BetterSqlite3(dbPath)
      writerDb.pragma("journal_mode = WAL")
      writerDb.pragma("busy_timeout = 5000")
      const ws = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      writerDb.prepare("insert into workspace (id, slug, name, created_at) values (?, 'w', 'W', ?)").run(
        ws,
        clock.now().toISOString(),
      )

      let i = 0
      const timer = setInterval(() => {
        try {
          i += 1
          writerDb
            .prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', ?, '{}', ?)")
            .run(ws, `src_01ARZ3NDEKTSV4RRFFQ69G${String(i).padStart(4, "0")}`, `s-${String(i)}`, clock.now().toISOString())
        } catch {
          // ignore transient lock during migration
        }
      }, 5)

      try {
        await new Promise((r) => setTimeout(r, 30))
        const files = createSqliteCatalogFiles()
        const snapPath = path.join(backupDir, "pre-migrate-live.db")
        await files.vacuumInto(dbPath, snapPath)

        const verified = await files.verify(snapPath)
        expect(verified.ok).toBe(true)
        expect(verified.integrityErrors).toEqual([])
      } finally {
        clearInterval(timer)
        writerDb.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: next_*.sql applies in test and dev builds and is refused in a release build; a changed frozen migration fails", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-next-"))
    const migDir = path.join(tmp, "migrations")
    mkdirSync(migDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))
      const nextSql =
        "create table next_feature_probe (workspace_id text not null references workspace(id), id text not null, primary key (workspace_id, id));\n"
      writeFileSync(path.join(migDir, "next_w99.sql"), nextSql, "utf8")

      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }

      // Refused in release build
      const releaseDbPath = path.join(tmp, "release.db")
      expect(() =>
        runMigrations({ dbPath: releaseDbPath, migrationsDir: migDir, clock, buildMode: "release" }),
      ).toThrow(MigrationNextRefusedError)

      // Applied in dev build
      const devDbPath = path.join(tmp, "dev.db")
      runMigrations({ dbPath: devDbPath, migrationsDir: migDir, clock, buildMode: "dev" })
      const devDb = new BetterSqlite3(devDbPath, { readonly: true })
      const nextTable = devDb
        .prepare("select name from sqlite_master where type = 'table' and name = 'next_feature_probe'")
        .get()
      expect(nextTable).toEqual({ name: "next_feature_probe" })
      devDb.close()

      // Changed frozen migration fails
      const frozenPath = path.join(migDir, "frozen.json")
      writeFileSync(
        frozenPath,
        JSON.stringify({ "0001_init.sql": sha256("wrong-content") }, null, 2),
        "utf8",
      )
      expect(() =>
        runMigrations({
          dbPath: path.join(tmp, "frozen.db"),
          migrationsDir: migDir,
          frozenPath,
          clock,
          buildMode: "dev",
        }),
      ).toThrow(MigrationChecksumError)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: an applied next_*.sql is recorded as next:<sha256> and relabelled to its number when the numbered file has the same content", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-mig-relabel-"))
    const migDir = path.join(tmp, "migrations")
    mkdirSync(migDir, { recursive: true })

    try {
      copyFileSync(path.join(MIGRATIONS_DIR, "0001_init.sql"), path.join(migDir, "0001_init.sql"))
      const nextSql =
        "create table relabel_probe (workspace_id text not null references workspace(id), id text not null, primary key (workspace_id, id));\n"
      const nextHash = sha256(nextSql)
      writeFileSync(path.join(migDir, "next_w99.sql"), nextSql, "utf8")

      const dbPath = path.join(tmp, "dev.db")
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }

      runMigrations({ dbPath, migrationsDir: migDir, clock, buildMode: "dev" })
      let db = new BetterSqlite3(dbPath, { readonly: true })
      const nextRow = db
        .prepare("select version, checksum from schema_migrations where version like 'next:%'")
        .get() as { version: string; checksum: string }
      expect(nextRow).toEqual({ version: `next:${nextHash}`, checksum: nextHash })
      db.close()

      // Replace next_w99.sql with numbered 0005_relabel.sql with identical content
      rmSync(path.join(migDir, "next_w99.sql"))
      writeFileSync(path.join(migDir, "0005_relabel.sql"), nextSql, "utf8")

      // Should relabel to 0005 without re-applying (re-applying CREATE TABLE would fail!)
      runMigrations({ dbPath, migrationsDir: migDir, clock, buildMode: "dev" })
      db = new BetterSqlite3(dbPath, { readonly: true })
      const rows = db.prepare("select version, checksum from schema_migrations order by version").all() as {
        version: string
        checksum: string
      }[]
      expect(rows.some((r) => r.version === "0005" && r.checksum === nextHash)).toBe(true)
      expect(rows.some((r) => r.version.startsWith("next:"))).toBe(false)
      db.close()

      // Changing 0005_relabel.sql content afterwards fails as tampered
      writeFileSync(path.join(migDir, "0005_relabel.sql"), `${nextSql}-- altered\n`, "utf8")
      expect(() => runMigrations({ dbPath, migrationsDir: migDir, clock, buildMode: "dev" })).toThrow(
        MigrationChecksumError,
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
