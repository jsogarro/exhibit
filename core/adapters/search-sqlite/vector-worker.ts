import { parentPort } from "node:worker_threads"

import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"

import type { Candidate, IndexFilter } from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { assertSafeIdent, vecTableNameForGeneration } from "./schema"
import { quantizeInt8, rescoreCount } from "./vector-quantize"

export interface VectorWorkerRequest {
  readonly requestId: number
  readonly dbPath: string
  readonly generation: number
  readonly vector: Float32Array
  readonly filter: IndexFilter
  readonly limit: number
  readonly offset: number
  readonly busyTimeoutMs: number
  readonly latch?: SharedArrayBuffer
}

export interface VectorWorkerResponse {
  readonly requestId: number
  readonly ok: boolean
  readonly candidates?: readonly Candidate[]
  readonly hasMore?: boolean
  readonly error?: string
}

interface RawVecHit {
  readonly doc_id: string
  readonly distance: number
}

interface DocMetaRow {
  readonly doc_id: string
  readonly document_id: string
  readonly document_version_id: string
  readonly series_id: string | null
  readonly publisher_id: string | null
  readonly edition_period: string | null
}

function matchesOptionalIds(allowed: readonly string[] | undefined, actual: string | null): boolean {
  if (!allowed || allowed.length === 0) return true
  return actual !== null && allowed.includes(actual)
}

function matchesStrictIds(allowed: readonly string[] | undefined, actual: string | null): boolean {
  if (allowed === undefined) return true
  if (allowed.length === 0) return false
  return actual !== null && allowed.includes(actual)
}

function matchesPeriodRange(actual: string | null, range: IndexFilter["editionPeriod"]): boolean {
  if (!range) return true
  if (!actual) return range.includeUndated === true
  if (range.from && actual < range.from) return false
  if (range.to && actual > range.to) return false
  return true
}

function matchesExtraFilter(meta: DocMetaRow | undefined, filter: IndexFilter): boolean {
  if (!meta) return false
  return (
    matchesOptionalIds(filter.documentIds, meta.document_id) &&
    matchesStrictIds(filter.documentVersionIds, meta.document_version_id) &&
    matchesOptionalIds(filter.seriesIds, meta.series_id) &&
    matchesOptionalIds(filter.publisherIds, meta.publisher_id) &&
    matchesPeriodRange(meta.edition_period, filter.editionPeriod)
  )
}

function filterSecondaryRows(
  db: BetterSqlite3.Database,
  rawRows: readonly RawVecHit[],
  params: { readonly generation: number; readonly ws: string; readonly filter: IndexFilter },
): readonly RawVecHit[] {
  const placeholders = rawRows.map(() => "?").join(", ")
  const metaRows = db
    .prepare(
      `SELECT doc_id, document_id, document_version_id, series_id, publisher_id, edition_period, kind
       FROM search_doc
       WHERE generation = ? AND workspace_id = ? AND doc_id IN (${placeholders})`,
    )
    .all(params.generation, params.ws, ...rawRows.map((r) => r.doc_id)) as (DocMetaRow & { readonly kind: "chart" | "table" })[]
  const metaById = new Map(metaRows.map((m) => [m.doc_id, m]))
  return rawRows.filter((r) => {
    const meta = metaById.get(r.doc_id)
    if (!meta) return false
    if (!matchesOptionalIds(params.filter.kinds, meta.kind)) return false
    return matchesExtraFilter(meta, params.filter)
  })
}

const int8Tables = new WeakMap<BetterSqlite3.Database, Map<string, boolean>>()

// Tables built before embedding_q existed keep serving by float scan until reconcile rebuilds them.
function hasInt8Column(db: BetterSqlite3.Database, vecTable: string): boolean {
  const perDb = int8Tables.get(db) ?? new Map<string, boolean>()
  int8Tables.set(db, perDb)
  const known = perDb.get(vecTable)
  if (known !== undefined) return known
  const found = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'embedding_q'").get(vecTable) !== undefined
  perDb.set(vecTable, found)
  return found
}

function knnRows(
  db: BetterSqlite3.Database,
  vecTable: string,
  p: { readonly vector: Float32Array; readonly k: number; readonly ws: string; readonly kind?: string; readonly quantised: boolean },
): RawVecHit[] {
  const clauses = [p.quantised ? "embedding_q MATCH vec_int8(?)" : "embedding MATCH ?", "k = ?", "workspace_id = ?"]
  const args: unknown[] = [p.quantised ? quantizeInt8(p.vector) : p.vector, p.k, p.ws]
  if (p.kind !== undefined) {
    clauses.push("kind = ?")
    args.push(p.kind)
  }
  return db
    .prepare(`SELECT doc_id, distance FROM "${vecTable}" WHERE ${clauses.join(" AND ")} ORDER BY distance`)
    .all(...args) as RawVecHit[]
}

function rescoreExact(
  db: BetterSqlite3.Database,
  p: { readonly vecTable: string; readonly vector: Float32Array; readonly rows: readonly RawVecHit[] },
): RawVecHit[] {
  const { vecTable, vector, rows } = p
  const exact = db.prepare(`SELECT vec_distance_cosine(embedding, ?) AS distance FROM "${vecTable}" WHERE doc_id = ?`)
  return rows.map((r) => ({ doc_id: r.doc_id, distance: (exact.get(vector, r.doc_id) as { readonly distance: number }).distance }))
}

export function executeVectorQueryOnDb(
  db: BetterSqlite3.Database,
  req: Pick<VectorWorkerRequest, "generation" | "vector" | "filter" | "limit" | "offset">,
): { readonly candidates: readonly Candidate[]; readonly hasMore: boolean } {
  if (req.filter.documentVersionIds?.length === 0) return { candidates: [], hasMore: false }
  const vecTable = vecTableNameForGeneration(req.generation)
  const ws = assertSafeIdent(req.filter.workspaceId, "workspaceId")
  const hasSecondaryFilter =
    (req.filter.documentIds?.length ?? 0) > 0 ||
    req.filter.documentVersionIds !== undefined ||
    (req.filter.seriesIds?.length ?? 0) > 0 ||
    (req.filter.publisherIds?.length ?? 0) > 0 ||
    req.filter.editionPeriod !== undefined
  const want = req.offset + req.limit + 1
  const oversampleK = Math.min(4096, Math.max(want * 4, hasSecondaryFilter ? 512 : 256))

  const quantised = hasInt8Column(db, vecTable)
  const needsSecondary = hasSecondaryFilter || (req.filter.kinds?.length ?? 0) > 1
  const rescoreK = Math.min(oversampleK, rescoreCount(want))
  const rawRows = knnRows(db, vecTable, {
    vector: req.vector,
    k: quantised && !needsSecondary ? rescoreK : oversampleK,
    ws,
    kind: req.filter.kinds?.length === 1 ? req.filter.kinds[0] : undefined,
    quantised,
  })

  const survivors =
    needsSecondary && rawRows.length > 0
      ? filterSecondaryRows(db, rawRows, { generation: req.generation, ws, filter: req.filter })
      : rawRows
  const filteredRows = quantised ? rescoreExact(db, { vecTable, vector: req.vector, rows: survivors.slice(0, rescoreK) }) : survivors

  const sorted = filteredRows
    .map((r) => ({ docId: r.doc_id as Id<"itv">, score: Math.round((1 - r.distance) * 1e9) / 1e9 }))
    .toSorted((a, b) => b.score - a.score || a.docId.localeCompare(b.docId))

  const slice = sorted.slice(req.offset, req.offset + req.limit)
  return {
    candidates: slice.map((item, idx) => ({
      docId: item.docId,
      rank: req.offset + idx + 1,
      score: item.score,
      arm: "vector" as const,
      matchedFields: ["vector"] as const,
    })),
    hasMore: sorted.length > req.offset + slice.length,
  }
}

if (parentPort) {
  const port = parentPort
  const dbCache = new Map<string, BetterSqlite3.Database>()

  const getReadDb = (dbPath: string, busyTimeoutMs: number): BetterSqlite3.Database => {
    const existing = dbCache.get(dbPath)
    if (existing) return existing
    const db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })
    sqliteVec.load(db)
    db.pragma(`busy_timeout = ${String(busyTimeoutMs)}`)
    db.pragma("trusted_schema = OFF")
    dbCache.set(dbPath, db)
    return db
  }

  port.on("message", (msg: VectorWorkerRequest | { readonly type: "close" }) => {
    if ("type" in msg) {
      for (const db of dbCache.values()) db.close()
      dbCache.clear()
      port.close()
      return
    }
    try {
      if (msg.latch) {
        Atomics.wait(new Int32Array(msg.latch), 0, 0, 15_000)
      }
      const db = getReadDb(msg.dbPath, msg.busyTimeoutMs)
      const vec = msg.vector instanceof Float32Array ? msg.vector : new Float32Array(msg.vector)
      const result = executeVectorQueryOnDb(db, {
        generation: msg.generation,
        vector: vec,
        filter: msg.filter,
        limit: msg.limit,
        offset: msg.offset,
      })
      const response: VectorWorkerResponse = {
        requestId: msg.requestId,
        ok: true,
        candidates: result.candidates,
        hasMore: result.hasMore,
      }
      port.postMessage(response, [])
    } catch (err) {
      const response: VectorWorkerResponse = {
        requestId: msg.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
      port.postMessage(response, [])
    }
  })
}
