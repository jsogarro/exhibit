import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"

import { quantizeInt8, rescoreCount } from "../../core/adapters/search-sqlite/vector-quantize"
import type { VectorCandidate, VectorHit, VectorLayout, VectorRecord } from "./candidate"

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export interface SqliteVecCandidateOptions {
  readonly dbPath: string
  readonly dims: number
  readonly layout?: VectorLayout
}

interface RawHitRow { readonly id: string; readonly distance: number }
interface WsQueryParams {
  readonly workspaceId: string
  readonly vector: Float32Array
  readonly k: number
  readonly kind?: "chart" | "table"
}

export function validateWorkspaceId(id: string): string {
  if (!SAFE_ID_RE.test(id)) throw new RangeError(`Invalid workspace identifier: "${id}"`)
  return id
}

function validateDims(dims: number): number {
  if (!Number.isInteger(dims) || dims <= 0) {
    throw new RangeError(`Vector dims must be a positive integer (got ${String(dims)})`)
  }
  return dims
}

function wsTableIdent(workspaceId: string): string {
  const safe = validateWorkspaceId(workspaceId)
  return `"vec_ws_${safe}"`
}

function assertDims(vector: Float32Array, dims: number): void {
  if (vector.length !== dims) {
    throw new RangeError(`Expected ${String(dims)} dims, got ${String(vector.length)}`)
  }
}

function toHits(rows: readonly RawHitRow[]): VectorHit[] {
  return rows
    .map((r) => ({ id: r.id, distance: r.distance, score: 1 - r.distance }))
    .toSorted((a, b) => a.distance - b.distance || a.id.localeCompare(b.id))
}

function openSqliteVecDb(dbPath: string): BetterSqlite3.Database {
  const db = new BetterSqlite3(dbPath)
  sqliteVec.load(db)
  if (dbPath !== ":memory:") db.pragma("journal_mode = WAL")
  return db
}

function createPartitionTable(db: BetterSqlite3.Database, dims: number): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS vec_items USING vec0(
      id TEXT PRIMARY KEY,
      workspace_id TEXT PARTITION KEY,
      kind TEXT,
      embedding FLOAT[${String(dims)}] distance_metric=cosine,
      embedding_q INT8[${String(dims)}] distance_metric=l2,
      chunk_size=256
    )
  `)
}

// Mirrors core/adapters/search-sqlite/vector-worker.ts: int8 scan for rescoreCount(k + 1) candidates, then exact cosine rescoring.
function createPartitionKeyCandidate(db: BetterSqlite3.Database, dims: number): VectorCandidate {
  createPartitionTable(db, dims)

  const upsertTx = db.transaction((records: readonly VectorRecord[]) => {
    const delStmt = db.prepare("DELETE FROM vec_items WHERE id = ?")
    const insStmt = db.prepare(
      "INSERT INTO vec_items(id, workspace_id, kind, embedding, embedding_q) VALUES (?, ?, ?, ?, vec_int8(?))",
    )
    for (const rec of records) {
      assertDims(rec.vector, dims)
      validateWorkspaceId(rec.workspaceId)
      delStmt.run(rec.id)
      insStmt.run(rec.id, rec.workspaceId, rec.kind ?? "chart", rec.vector, quantizeInt8(rec.vector))
    }
  })

  const deleteTx = db.transaction((ids: readonly string[]): number => {
    const delStmt = db.prepare("DELETE FROM vec_items WHERE id = ?")
    let deleted = 0
    for (const id of ids) deleted += delStmt.run(id).changes
    return deleted
  })

  return {
    name: "sqlite-vec",
    layout: "partition-key",
    dims,
    upsert: (records) => { upsertTx(records); return Promise.resolve() },
    query: (vector, k, filter) => {
      assertDims(vector, dims)
      const clauses = ["embedding_q MATCH vec_int8(?)", "k = ?"]
      const params: unknown[] = [quantizeInt8(vector), rescoreCount(k + 1)]
      if (filter?.workspaceId !== undefined) {
        clauses.push("workspace_id = ?")
        params.push(validateWorkspaceId(filter.workspaceId))
      }
      if (filter?.kind !== undefined) {
        clauses.push("kind = ?")
        params.push(filter.kind)
      }
      const sql = `SELECT id FROM vec_items WHERE ${clauses.join(" AND ")}`
      const exact = db.prepare("SELECT vec_distance_cosine(embedding, ?) AS distance FROM vec_items WHERE id = ?")
      const rows = (db.prepare(sql).all(...params) as { readonly id: string }[]).map((r) => ({
        id: r.id,
        distance: (exact.get(vector, r.id) as { readonly distance: number }).distance,
      }))
      return Promise.resolve(toHits(rows).slice(0, k))
    },
    deleteIds: (ids) => Promise.resolve(deleteTx(ids)),
    rebuild: (records) => {
      db.exec("DROP TABLE IF EXISTS vec_items")
      createPartitionTable(db, dims)
      upsertTx(records)
      return Promise.resolve()
    },
    close: () => { db.close(); return Promise.resolve() },
  }
}

function querySingleWorkspaceTable(db: BetterSqlite3.Database, p: WsQueryParams): RawHitRow[] {
  const table = wsTableIdent(p.workspaceId)
  if (p.kind !== undefined) {
    return db
      .prepare(`SELECT id, distance FROM ${table} WHERE embedding MATCH ? AND k = ? AND kind = ? ORDER BY distance`)
      .all(p.vector, p.k, p.kind) as RawHitRow[]
  }
  return db
    .prepare(`SELECT id, distance FROM ${table} WHERE embedding MATCH ? AND k = ? ORDER BY distance`)
    .all(p.vector, p.k) as RawHitRow[]
}

function initWorkspaceMeta(db: BetterSqlite3.Database): Set<string> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vec_workspaces (workspace_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS vec_id_map (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
  `)
  const rows = db.prepare("SELECT workspace_id FROM vec_workspaces").all() as { readonly workspace_id: string }[]
  return new Set(rows.map((r) => r.workspace_id))
}

function makeWorkspaceUpsertTx(
  db: BetterSqlite3.Database,
  dims: number,
  ensured: Set<string>,
): (records: readonly VectorRecord[]) => void {
  const ensureTable = (workspaceId: string): string => {
    const safeWs = validateWorkspaceId(workspaceId)
    const table = wsTableIdent(safeWs)
    if (!ensured.has(safeWs)) {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(id TEXT PRIMARY KEY, kind TEXT, embedding FLOAT[${String(dims)}] distance_metric=cosine)`)
      db.prepare("INSERT OR IGNORE INTO vec_workspaces(workspace_id) VALUES (?)").run(safeWs)
      ensured.add(safeWs)
    }
    return table
  }
  return db.transaction((records: readonly VectorRecord[]) => {
    const findOld = db.prepare("SELECT workspace_id FROM vec_id_map WHERE id = ?")
    const putMap = db.prepare("INSERT OR REPLACE INTO vec_id_map(id, workspace_id) VALUES (?, ?)")
    for (const rec of records) {
      assertDims(rec.vector, dims)
      const old = findOld.get(rec.id) as { readonly workspace_id: string } | undefined
      if (old) db.prepare(`DELETE FROM ${wsTableIdent(old.workspace_id)} WHERE id = ?`).run(rec.id)
      const table = ensureTable(rec.workspaceId)
      db.prepare(`INSERT INTO ${table}(id, kind, embedding) VALUES (?, ?, ?)`).run(rec.id, rec.kind ?? "chart", rec.vector)
      putMap.run(rec.id, rec.workspaceId)
    }
  })
}

function makeWorkspaceDeleteTx(db: BetterSqlite3.Database): (ids: readonly string[]) => number {
  return db.transaction((ids: readonly string[]): number => {
    const findOld = db.prepare("SELECT workspace_id FROM vec_id_map WHERE id = ?")
    const delMap = db.prepare("DELETE FROM vec_id_map WHERE id = ?")
    let deleted = 0
    for (const id of ids) {
      const old = findOld.get(id) as { readonly workspace_id: string } | undefined
      if (!old) continue
      deleted += db.prepare(`DELETE FROM ${wsTableIdent(old.workspace_id)} WHERE id = ?`).run(id).changes
      delMap.run(id)
    }
    return deleted
  })
}

function createTablePerWorkspaceCandidate(db: BetterSqlite3.Database, dims: number): VectorCandidate {
  const ensured = initWorkspaceMeta(db)
  const upsertTx = makeWorkspaceUpsertTx(db, dims, ensured)
  const deleteTx = makeWorkspaceDeleteTx(db)

  return {
    name: "sqlite-vec",
    layout: "table-per-workspace",
    dims,
    upsert: (records) => { upsertTx(records); return Promise.resolve() },
    query: (vector, k, filter) => {
      assertDims(vector, dims)
      if (filter?.workspaceId !== undefined) {
        const ws = validateWorkspaceId(filter.workspaceId)
        if (!ensured.has(ws)) return Promise.resolve([])
        return Promise.resolve(toHits(querySingleWorkspaceTable(db, { workspaceId: ws, vector, k, kind: filter.kind })))
      }
      const merged: RawHitRow[] = []
      for (const ws of ensured) merged.push(...querySingleWorkspaceTable(db, { workspaceId: ws, vector, k, kind: filter?.kind }))
      return Promise.resolve(toHits(merged).slice(0, k))
    },
    deleteIds: (ids) => Promise.resolve(deleteTx(ids)),
    rebuild: (records) => {
      for (const ws of ensured) db.exec(`DROP TABLE IF EXISTS ${wsTableIdent(ws)}`)
      ensured.clear()
      db.exec("DELETE FROM vec_workspaces; DELETE FROM vec_id_map;")
      upsertTx(records)
      return Promise.resolve()
    },
    close: () => { db.close(); return Promise.resolve() },
  }
}

export function createSqliteVecCandidate(options: SqliteVecCandidateOptions): VectorCandidate {
  const dims = validateDims(options.dims)
  const db = openSqliteVecDb(options.dbPath)
  return (options.layout ?? "partition-key") === "table-per-workspace"
    ? createTablePerWorkspaceCandidate(db, dims)
    : createPartitionKeyCandidate(db, dims)
}

export function getSqliteVecVersion(): string {
  const db = new BetterSqlite3(":memory:")
  try {
    sqliteVec.load(db)
    return (db.prepare("SELECT vec_version() AS version").get() as { readonly version: string }).version
  } finally {
    db.close()
  }
}
