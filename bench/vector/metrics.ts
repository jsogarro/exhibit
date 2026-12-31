import { existsSync, readFileSync, statSync } from "node:fs"
import { performance } from "node:perf_hooks"

import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"

import { validateWorkspaceId } from "./sqlite-vec"

export interface KeywordLayoutProbeOptions {
  readonly dbPath: string
  readonly workspaceCount: number
  readonly docsPerWorkspace?: number
}

export interface KeywordLayoutProbeResult {
  readonly workspaceCount: number
  readonly ftsTableCount: number
  readonly openTimeMs: number
  readonly fileSizeBytes: number
}

export interface PurgeResidueProbeOptions { readonly dbPath: string; readonly dims: number }

export interface PurgeResidueProbeResult {
  readonly plantedBytesHex: string
  readonly beforeCount: number
  readonly afterCount: number
  readonly walBytesAfter: number
  readonly beforeVectorHits: readonly string[]
  readonly afterVectorHits: readonly string[]
  readonly beforeFtsHits: readonly string[]
  readonly afterFtsHits: readonly string[]
  readonly keptHitsMatch: boolean
}

export function recallAtK(
  exactIds: readonly string[],
  candidateIds: readonly string[],
  k: number,
): number {
  const expected = exactIds.slice(0, k)
  if (expected.length === 0) return 1
  const actual = new Set(candidateIds.slice(0, k))
  let hits = 0
  for (const id of expected) {
    if (actual.has(id)) hits += 1
  }
  return hits / expected.length
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].toSorted((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

export function median(values: readonly number[]): number {
  return percentile(values, 50)
}

export function iqr(values: readonly number[]): number {
  return percentile(values, 75) - percentile(values, 25)
}

export function probeKeywordLayout(options: KeywordLayoutProbeOptions): KeywordLayoutProbeResult {
  const { dbPath, workspaceCount } = options
  const docsPerWorkspace = options.docsPerWorkspace ?? 1
  if (!Number.isInteger(workspaceCount) || workspaceCount < 0) {
    throw new RangeError(`workspaceCount must be a non-negative integer (got ${String(workspaceCount)})`)
  }
  if (workspaceCount === 0) {
    return { workspaceCount: 0, ftsTableCount: 0, openTimeMs: 0, fileSizeBytes: 0 }
  }

  const writer = new BetterSqlite3(dbPath)
  writer.pragma("journal_mode = WAL")
  writer.transaction(() => {
    for (let i = 0; i < workspaceCount; i += 1) {
      const wsId = validateWorkspaceId(`ws_${String(i + 1).padStart(4, "0")}`)
      const table = `"fts_${wsId}"`
      writer.exec(`CREATE VIRTUAL TABLE ${table} USING fts5(id UNINDEXED, title, body)`)
      const ins = writer.prepare(`INSERT INTO ${table}(id, title, body) VALUES (?, ?, ?)`)
      for (let d = 0; d < docsPerWorkspace; d += 1) {
        ins.run(`itv_${wsId}_${String(d)}`, `Chart ${String(d)}`, `Quarterly GDP rose 1,234 bps`)
      }
    }
  })()
  writer.pragma("wal_checkpoint(TRUNCATE)")
  writer.close()

  const start = performance.now()
  const reader = new BetterSqlite3(dbPath, { readonly: true })
  const countRow = reader
    .prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name LIKE 'fts_ws_%' AND sql LIKE '%USING fts5%'",
    )
    .get() as { readonly cnt: number }
  reader.close()
  const openTimeMs = performance.now() - start
  const fileSizeBytes = existsSync(dbPath) ? statSync(dbPath).size : 0
  return { workspaceCount, ftsTableCount: countRow.cnt, openTimeMs, fileSizeBytes }
}

function countByteOccurrences(filePath: string, needle: Buffer): number {
  if (!existsSync(filePath)) return 0
  const buf = readFileSync(filePath)
  let count = 0
  let pos = 0
  while (pos <= buf.length - needle.length) {
    const found = buf.indexOf(needle, pos)
    if (found === -1) break
    count += 1
    pos = found + 1
  }
  return count
}

function makePlantedVector(dims: number): Float32Array {
  const vec = new Float32Array(dims)
  for (let i = 0; i < dims; i += 1) {
    vec[i] = (i % 2 === 0 ? 1 : -1) * (0.13579135 + i * 0.017319)
  }
  return vec
}

function makeKeptVector(dims: number): Float32Array {
  const vec = new Float32Array(dims)
  for (let i = 0; i < dims; i += 1) {
    vec[i] = i === 0 ? 1 : 0.25 / (i + 1)
  }
  return vec
}

function queryKeptHits(
  db: BetterSqlite3.Database,
  ftsTable: string,
  keptVec: Float32Array,
): { readonly vectorHits: string[]; readonly ftsHits: string[] } {
  const vectorHits = (
    db
      .prepare("SELECT id FROM vec_items WHERE embedding MATCH ? AND k = 1")
      .all(keptVec) as { readonly id: string }[]
  ).map((r) => r.id)
  const ftsHits = (
    db
      .prepare(`SELECT id FROM ${ftsTable} WHERE ${ftsTable} MATCH 'retained'`)
      .all() as { readonly id: string }[]
  ).map((r) => r.id)
  return { vectorHits, ftsHits }
}

function seedResidueDb(
  db: BetterSqlite3.Database,
  ftsTable: string,
  vectors: { readonly dims: number; readonly plantedVec: Float32Array; readonly keptVec: Float32Array },
): void {
  db.exec(`
    CREATE VIRTUAL TABLE vec_items USING vec0(
      id TEXT PRIMARY KEY,
      embedding FLOAT[${String(vectors.dims)}] distance_metric=cosine
    );
    CREATE VIRTUAL TABLE ${ftsTable} USING fts5(id UNINDEXED, body);
  `)
  const insVec = db.prepare("INSERT INTO vec_items(id, embedding) VALUES (?, ?)")
  const insFts = db.prepare(`INSERT INTO ${ftsTable}(id, body) VALUES (?, ?)`)
  insVec.run("itv_victim_00000000000000000", vectors.plantedVec)
  insVec.run("itv_kept_0000000000000000000", vectors.keptVec)
  insFts.run("itv_victim_00000000000000000", "secret canary deleted figure 987654")
  insFts.run("itv_kept_0000000000000000000", "retained quarterly revenue growth")
  db.pragma("wal_checkpoint(TRUNCATE)")
}

export function probePurgeResidue(options: PurgeResidueProbeOptions): PurgeResidueProbeResult {
  const { dbPath, dims } = options
  const db = new BetterSqlite3(dbPath)
  sqliteVec.load(db)
  db.pragma("journal_mode = WAL")

  const ftsTable = `"fts_${validateWorkspaceId("ws_01")}"`
  const plantedVec = makePlantedVector(dims)
  const keptVec = makeKeptVector(dims)
  const plantedBuf = Buffer.from(plantedVec.buffer, plantedVec.byteOffset, plantedVec.byteLength)

  seedResidueDb(db, ftsTable, { dims, plantedVec, keptVec })
  const before = queryKeptHits(db, ftsTable, keptVec)
  const beforeCount =
    countByteOccurrences(dbPath, plantedBuf) + countByteOccurrences(`${dbPath}-wal`, plantedBuf)

  db.prepare("DELETE FROM vec_items WHERE id = ?").run("itv_victim_00000000000000000")
  db.prepare(`DELETE FROM ${ftsTable} WHERE id = ?`).run("itv_victim_00000000000000000")
  // Compaction steps per spec §6.5: FTS5 optimize, VACUUM, wal_checkpoint(TRUNCATE).
  db.exec(`INSERT INTO ${ftsTable}(${ftsTable}) VALUES('optimize')`)
  db.exec("VACUUM")
  db.pragma("wal_checkpoint(TRUNCATE)")

  const after = queryKeptHits(db, ftsTable, keptVec)
  db.close()

  const afterCount =
    countByteOccurrences(dbPath, plantedBuf) + countByteOccurrences(`${dbPath}-wal`, plantedBuf)
  const walBytesAfter = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0
  return {
    plantedBytesHex: plantedBuf.toString("hex"),
    beforeCount,
    afterCount,
    walBytesAfter,
    beforeVectorHits: before.vectorHits,
    afterVectorHits: after.vectorHits,
    beforeFtsHits: before.ftsHits,
    afterFtsHits: after.ftsHits,
    keptHitsMatch:
      JSON.stringify(before.vectorHits) === JSON.stringify(after.vectorHits) &&
      JSON.stringify(before.ftsHits) === JSON.stringify(after.ftsHits),
  }
}
