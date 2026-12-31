import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync } from "node:fs"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"

import type {
  CatalogFiles,
  CatalogInspectResult,
  CatalogStore,
  CatalogVerifyResult,
  CorpusMeta,
  RebaselineOptions,
} from "../../application/ports/catalog"
import { systemClock } from "../clock"
import { createNodeIdGen } from "../idgen"
import { configureSqliteConnection } from "../sqlite-pragmas"
import { createSqliteCatalogStore } from "./store"

function readJournalModeFromHeader(dbPath: string): "wal" | "delete" | "other" {
  const buf = Buffer.alloc(100)
  const fd = openSync(dbPath, "r")
  try {
    const bytesRead = readSync(fd, buf, 0, 100, 0)
    if (bytesRead < 20) {
      return "other"
    }
  } finally {
    closeSync(fd)
  }
  const writeVer = buf[18]
  const readVer = buf[19]
  if (writeVer === 2 && readVer === 2) {
    return "wal"
  }
  if (writeVer === 1 && readVer === 1) {
    return "delete"
  }
  return "other"
}

function readCorpusRow(dbPath: string): CorpusMeta | null {
  // Always open mode=ro (never immutable=1) so WAL commits from live processes are visible (V5A-19)
  const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })
  try {
    const hasTable = db
      .prepare("select 1 from sqlite_master where type = 'table' and name = 'corpus'")
      .get()
    if (!hasTable) {
      return null
    }
    const row = db
      .prepare("select corpus_id, schema_version, created_at from corpus where singleton = 1")
      .get() as { corpus_id: string; schema_version: number; created_at: string } | undefined
    if (!row) {
      return null
    }
    return {
      corpusId: row.corpus_id,
      schemaVersion: row.schema_version,
      createdAt: row.created_at,
    }
  } finally {
    db.close()
  }
}

function inspectCatalog(dbPath: string): CatalogInspectResult {
  if (!existsSync(dbPath)) {
    return { exists: false, journalMode: null, corpus: null }
  }
  return {
    exists: true,
    journalMode: readJournalModeFromHeader(dbPath),
    corpus: readCorpusRow(dbPath),
  }
}

function verifyCatalog(dbPath: string): CatalogVerifyResult {
  const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })
  try {
    db.pragma("foreign_keys = ON")
    const integrityRows = db.pragma("integrity_check") as { integrity_check: string }[]
    const integrityErrors = integrityRows
      .map((r) => r.integrity_check)
      .filter((msg) => msg.toLowerCase() !== "ok")
    const foreignKeyErrors = db.pragma("foreign_key_check") as unknown[]
    return {
      ok: integrityErrors.length === 0 && foreignKeyErrors.length === 0,
      integrityErrors,
      foreignKeyErrors,
    }
  } finally {
    db.close()
  }
}

function vacuumCatalogInto(sourceDbPath: string, destPath: string): void {
  mkdirSync(path.dirname(destPath), { recursive: true })
  const tmpDest = `${destPath}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(16).slice(2)}`
  const escapedTmp = tmpDest.replaceAll("'", "''")
  const db = new BetterSqlite3(sourceDbPath, { readonly: true, fileMustExist: true })
  try {
    db.pragma("busy_timeout = 5000")
    db.exec(`VACUUM INTO '${escapedTmp}'`)
    renameSync(tmpDest, destPath)
  } catch (err) {
    rmSync(tmpDest, { force: true })
    throw err
  } finally {
    db.close()
  }
}

function openCatalogAt(rootDir: string): CatalogStore {
  return createSqliteCatalogStore({
    dbPath: path.join(rootDir, "catalog.db"),
    clock: systemClock,
    idGen: createNodeIdGen(systemClock),
  })
}

function rebaselineCatalog(options: RebaselineOptions): void {
  const dbPath = path.join(options.rootDir, "catalog.db")
  const db = new BetterSqlite3(dbPath)
  try {
    configureSqliteConnection(db, {
      wal: true,
      synchronous: "FULL",
      foreignKeys: true,
      trustedSchema: false,
      busyTimeoutMs: 5_000,
    })
    db.exec("BEGIN IMMEDIATE")
    try {
      db.prepare("delete from schema_migrations").run()
      db.prepare(
        "insert into schema_migrations (version, name, checksum, applied_at, app_version) values ('0001', '0001_init.sql', ?, ?, ?)",
      ).run(options.checksum, options.appliedAt, options.appVersion)
      db.pragma("user_version = 1")
      db.exec("COMMIT")
    } catch (err) {
      if (db.inTransaction) {
        db.exec("ROLLBACK")
      }
      throw err
    }
  } finally {
    db.close()
  }
}

function listReferencedBlobsInSnapshot(
  dbPath: string,
  refs: readonly { readonly table: string; readonly column: string }[],
): readonly { readonly workspaceId: string; readonly sha256: string; readonly storageKey: string }[] {
  const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })
  try {
    const unionParts = refs.map(
      (r) =>
        `select workspace_id, ${r.column} as sha256 from ${r.table} where ${r.column} is not null`,
    )
    const sql = `select distinct b.workspace_id, b.sha256, b.storage_key
      from blob b
      join (${unionParts.join(" union ")}) r
        on r.workspace_id = b.workspace_id and r.sha256 = b.sha256
      order by b.workspace_id asc, b.sha256 asc`
    const rows = db.prepare(sql).all() as {
      readonly workspace_id: string
      readonly sha256: string
      readonly storage_key: string
    }[]
    return rows.map((r) => ({
      workspaceId: r.workspace_id,
      sha256: r.sha256,
      storageKey: r.storage_key,
    }))
  } finally {
    db.close()
  }
}

export function createSqliteCatalogFiles(): CatalogFiles {
  return {
    inspect: (dbPath: string) => Promise.resolve(inspectCatalog(dbPath)),
    verify: (dbPath: string) => Promise.resolve(verifyCatalog(dbPath)),
    vacuumInto: (sourceDbPath: string, destPath: string) => {
      vacuumCatalogInto(sourceDbPath, destPath)
      return Promise.resolve()
    },
    openAt: (rootDir: string) => Promise.resolve(openCatalogAt(rootDir)),
    rebaseline: (options: RebaselineOptions) => {
      rebaselineCatalog(options)
      return Promise.resolve()
    },
    listReferencedBlobs: (dbPath, refs) =>
      Promise.resolve(listReferencedBlobsInSnapshot(dbPath, refs)),
  }
}
