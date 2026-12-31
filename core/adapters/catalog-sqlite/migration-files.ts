import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import type Database from "better-sqlite3"

export class MigrationChecksumError extends Error {
  readonly code = "migration_checksum_mismatch"
  constructor(message: string) {
    super(message)
    this.name = "MigrationChecksumError"
  }
}

export class MigrationDowngradeError extends Error {
  readonly code = "migration_downgrade_refused"
  constructor(dbVersion: number, maxVersion: number) {
    super(`Database schema version ${String(dbVersion)} is newer than binary max ${String(maxVersion)}`)
    this.name = "MigrationDowngradeError"
  }
}

export class MigrationNextRefusedError extends Error {
  readonly code = "migration_next_refused"
  constructor(files: readonly string[]) {
    super(`Unnumbered next_*.sql migrations refused in release build: ${files.join(", ")}`)
    this.name = "MigrationNextRefusedError"
  }
}

export class MigrationForeignKeyError extends Error {
  readonly code = "migration_foreign_key_violation"
  constructor(file: string, count: number) {
    super(`Migration ${file} failed foreign_key_check with ${String(count)} violation(s)`)
    this.name = "MigrationForeignKeyError"
  }
}

export interface MigrationFile {
  readonly kind: "numbered" | "next"
  readonly version: string
  readonly numericVersion: number | null
  readonly name: string
  readonly sql: string
  readonly checksum: string
  readonly isRebuild: boolean
}

export interface AppliedRow {
  readonly version: string
  readonly name: string
  readonly checksum: string
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export function loadMigrationFiles(migrationsDir: string): {
  readonly numbered: readonly MigrationFile[]
  readonly next: readonly MigrationFile[]
} {
  const entries = readdirSync(migrationsDir).toSorted()
  const numbered: MigrationFile[] = []
  const next: MigrationFile[] = []

  for (const name of entries) {
    const numMatch = /^(\d{4})_.*\.sql$/.exec(name)
    if (numMatch) {
      const sql = readFileSync(path.join(migrationsDir, name), "utf8")
      const checksum = sha256Text(sql)
      numbered.push({
        kind: "numbered",
        version: numMatch[1],
        numericVersion: Number(numMatch[1]),
        name,
        sql,
        checksum,
        isRebuild: sql.includes("-- REBUILD_TABLES"),
      })
      continue
    }
    if (/^next_.*\.sql$/.test(name)) {
      const sql = readFileSync(path.join(migrationsDir, name), "utf8")
      const checksum = sha256Text(sql)
      next.push({
        kind: "next",
        version: `next:${checksum}`,
        numericVersion: null,
        name,
        sql,
        checksum,
        isRebuild: sql.includes("-- REBUILD_TABLES"),
      })
    }
  }

  numbered.sort((a, b) => (a.numericVersion ?? 0) - (b.numericVersion ?? 0))
  return { numbered, next }
}

export function verifyFrozenChecksums(migrationsDir: string, frozenPath: string): void {
  if (!existsSync(frozenPath)) {
    return
  }
  const frozen = JSON.parse(readFileSync(frozenPath, "utf8")) as Record<string, string>
  for (const [filename, expected] of Object.entries(frozen)) {
    const full = path.join(migrationsDir, filename)
    if (!existsSync(full)) {
      throw new MigrationChecksumError(`Frozen migration file missing: ${filename}`)
    }
    const actual = sha256Text(readFileSync(full, "utf8"))
    if (actual !== expected) {
      throw new MigrationChecksumError(`Frozen migration checksum mismatch for ${filename}`)
    }
  }
}

function validateOneAppliedRow(
  row: AppliedRow,
  numberedByVer: ReadonlyMap<string, MigrationFile>,
  maxFileVersion: number,
): number {
  if (row.version.startsWith("next:")) {
    return 0
  }
  const verNum = Number(row.version)
  if (!Number.isFinite(verNum)) {
    return 0
  }
  if (verNum > maxFileVersion) {
    throw new MigrationDowngradeError(verNum, maxFileVersion)
  }
  const file = numberedByVer.get(row.version)
  if (!file) {
    throw new MigrationChecksumError(`Applied migration ${row.version} missing from migrations directory`)
  }
  if (row.checksum !== file.checksum) {
    throw new MigrationChecksumError(
      `Migration ${file.name} checksum mismatch (recorded ${row.checksum}, file ${file.checksum})`,
    )
  }
  return verNum
}

export function validateAppliedAgainstFiles(
  applied: ReadonlyMap<string, AppliedRow>,
  numbered: readonly MigrationFile[],
): { readonly currentNumberedMax: number } {
  const numberedByVer = new Map(numbered.map((f) => [f.version, f]))
  const maxFileVersion = numbered.reduce((max, f) => Math.max(max, f.numericVersion ?? 0), 0)
  let currentNumberedMax = 0

  for (const row of applied.values()) {
    const verNum = validateOneAppliedRow(row, numberedByVer, maxFileVersion)
    if (verNum > currentNumberedMax) {
      currentNumberedMax = verNum
    }
  }

  return { currentNumberedMax }
}

export function dumpSchemaSnapshot(db: Database.Database): string {
  const rows = db
    .prepare(
      `select type, name, tbl_name, sql from sqlite_schema
       where sql is not null and name not like 'sqlite_%'
       order by case type when 'table' then 1 when 'view' then 2 when 'index' then 3 when 'trigger' then 4 else 5 end, name`,
    )
    .all() as { readonly sql: string }[]
  return `${rows.map((r) => `${r.sql.trim()};`).join("\n\n")}\n`
}
