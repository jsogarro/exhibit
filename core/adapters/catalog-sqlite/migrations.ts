import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import {
  type AppliedRow,
  dumpSchemaSnapshot,
  loadMigrationFiles,
  MigrationChecksumError,
  MigrationDowngradeError,
  type MigrationFile,
  MigrationForeignKeyError,
  MigrationNextRefusedError,
  validateAppliedAgainstFiles,
  verifyFrozenChecksums,
} from "./migration-files"
import { openMigrationConnection } from "./writer"

export {
  dumpSchemaSnapshot,
  MigrationChecksumError,
  MigrationDowngradeError,
  MigrationForeignKeyError,
  MigrationNextRefusedError,
}

export type BuildMode = "dev" | "test" | "release"

export interface RunMigrationsOptions {
  readonly dbPath: string
  readonly migrationsDir: string
  readonly backupDir?: string
  readonly frozenPath?: string
  readonly clock: Clock
  readonly buildMode?: BuildMode
  readonly appVersion?: string
}

interface BackupParams {
  readonly db: Database.Database
  readonly backupDir: string
  readonly fromVersion: number
  readonly toVersion: number
  readonly clock: Clock
}

function createPreMigrateBackup(params: BackupParams): string {
  mkdirSync(params.backupDir, { recursive: true })
  const stamp = params.clock.now().toISOString().replaceAll(/[:.]/g, "-")
  const fromStr = String(params.fromVersion).padStart(4, "0")
  const toStr = String(params.toVersion).padStart(4, "0")
  const destPath = path.join(params.backupDir, `pre-migrate-${fromStr}-to-${toStr}-${stamp}.db`)
  const tmpPath = `${destPath}.tmp-${String(process.pid)}-${Math.random().toString(16).slice(2)}`
  const escaped = tmpPath.replaceAll("'", "''")
  try {
    params.db.exec(`VACUUM INTO '${escaped}'`)
    renameSync(tmpPath, destPath)
    return destPath
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
  const deadline = Date.now() + 15_000
  let acquired = false
  while (!acquired) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx" })
      acquired = true
    } catch (err) {
      const code = (err as { readonly code?: string }).code
      if (code !== "EEXIST" || Date.now() >= deadline) {
        throw err
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try {
    return fn()
  } finally {
    rmSync(lockPath, { force: true })
  }
}

function readAppliedRows(db: Database.Database): Map<string, AppliedRow> {
  const rows = db.prepare("select version, name, checksum from schema_migrations").all() as AppliedRow[]
  return new Map(rows.map((r) => [r.version, r]))
}

function relabelOneNextRow(
  db: Database.Database,
  applied: ReadonlyMap<string, AppliedRow>,
  file: MigrationFile,
): void {
  const nextKey = `next:${file.checksum}`
  if (!applied.has(nextKey) || applied.has(file.version)) {
    return
  }
  db.prepare("update schema_migrations set version = ?, name = ? where version = ?").run(
    file.version,
    file.name,
    nextKey,
  )
  if (file.numericVersion !== null) {
    const curUserVer = Number(db.pragma("user_version", { simple: true }))
    if (file.numericVersion > curUserVer) {
      db.pragma(`user_version = ${String(file.numericVersion)}`)
    }
  }
}

function relabelNextRows(db: Database.Database, numbered: readonly MigrationFile[]): void {
  db.exec("BEGIN IMMEDIATE")
  try {
    const applied = readAppliedRows(db)
    for (const file of numbered) {
      relabelOneNextRow(db, applied, file)
    }
    db.exec("COMMIT")
  } catch (err) {
    if (db.inTransaction) {
      db.exec("ROLLBACK")
    }
    throw err
  }
}

interface ApplyParams {
  readonly db: Database.Database
  readonly file: MigrationFile
  readonly appliedAt: string
  readonly appVersion: string
}

function executeMigrationBody(params: ApplyParams): boolean {
  const { db, file, appliedAt, appVersion } = params
  const exists = db.prepare("select 1 from schema_migrations where version = ?").get(file.version)
  if (exists) {
    db.exec("ROLLBACK")
    return false
  }
  db.exec(file.sql)
  if (file.isRebuild) {
    const fkErrors = db.pragma("foreign_key_check") as unknown[]
    if (fkErrors.length > 0) {
      throw new MigrationForeignKeyError(file.name, fkErrors.length)
    }
  }
  db.prepare(
    "insert into schema_migrations (version, name, checksum, applied_at, app_version) values (?, ?, ?, ?, ?)",
  ).run(file.version, file.name, file.checksum, appliedAt, appVersion)
  if (file.numericVersion !== null) {
    db.pragma(`user_version = ${String(file.numericVersion)}`)
  }
  db.exec("COMMIT")
  return true
}

function applyOneMigration(params: ApplyParams): boolean {
  const { db, file } = params
  if (file.isRebuild) {
    db.pragma("foreign_keys = OFF")
  }
  try {
    db.exec("BEGIN IMMEDIATE")
    try {
      return executeMigrationBody(params)
    } catch (err) {
      if (db.inTransaction) {
        db.exec("ROLLBACK")
      }
      throw err
    }
  } finally {
    if (file.isRebuild) {
      db.pragma("foreign_keys = ON")
    }
  }
}

function applyPendingInLockedDb(params: {
  readonly options: RunMigrationsOptions
  readonly numbered: readonly MigrationFile[]
  readonly next: readonly MigrationFile[]
  readonly appVersion: string
}): { readonly applied: readonly string[]; readonly schemaVersion: number; readonly backupPath: string | null } {
  const { options, numbered, next, appVersion } = params
  const db = openMigrationConnection(options.dbPath)
  try {
    db.exec(`
      create table if not exists schema_migrations (
        version     text primary key,
        name        text not null,
        checksum    text not null,
        applied_at  text not null,
        app_version text not null
      );
    `)
    relabelNextRows(db, numbered)
    const appliedMap = readAppliedRows(db)
    const { currentNumberedMax } = validateAppliedAgainstFiles(appliedMap, numbered)

    const allPending = [...numbered, ...next].filter((f) => !appliedMap.has(f.version))
    let backupPath: string | null = null
    if (allPending.length > 0 && appliedMap.size > 0 && options.backupDir) {
      const toVersion = numbered.reduce((m, f) => Math.max(m, f.numericVersion ?? 0), currentNumberedMax)
      backupPath = createPreMigrateBackup({
        db,
        backupDir: options.backupDir,
        fromVersion: currentNumberedMax,
        toVersion,
        clock: options.clock,
      })
    }

    const newlyApplied: string[] = []
    const appliedAt = options.clock.now().toISOString()
    for (const file of allPending) {
      if (applyOneMigration({ db, file, appliedAt, appVersion })) {
        newlyApplied.push(file.version)
      }
    }
    return {
      applied: newlyApplied,
      schemaVersion: Number(db.pragma("user_version", { simple: true })),
      backupPath,
    }
  } finally {
    db.close()
  }
}

export function runMigrations(options: RunMigrationsOptions): {
  readonly applied: readonly string[]
  readonly schemaVersion: number
  readonly backupPath: string | null
} {
  const buildMode: BuildMode = options.buildMode ?? (process.env.NODE_ENV === "production" ? "release" : "dev")
  const appVersion = options.appVersion ?? "0.1.0"
  const frozenPath = options.frozenPath ?? path.join(options.migrationsDir, "frozen.json")

  verifyFrozenChecksums(options.migrationsDir, frozenPath)

  const { numbered, next } = loadMigrationFiles(options.migrationsDir)
  if (buildMode === "release" && next.length > 0) {
    throw new MigrationNextRefusedError(next.map((f) => f.name))
  }

  mkdirSync(path.dirname(options.dbPath), { recursive: true })
  return withFileLock(`${options.dbPath}.migrate.lock`, () =>
    applyPendingInLockedDb({ options, numbered, next, appVersion }),
  )
}
