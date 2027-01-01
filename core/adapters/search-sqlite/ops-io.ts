import { statSync } from "node:fs"

import type BetterSqlite3 from "better-sqlite3"

import type { Candidate, IndexDoc, IndexFilter, MatchedField } from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { FTS_BM25_WEIGHTS_V1, FTS_BM25_WEIGHTS_V2 } from "../../domain/search/field-recipe"
import { ftsQuery, tokenizeFtsInput } from "../../domain/search/fts-query"
import { quantizeInt8 } from "./vector-quantize"

export interface ExistingDocRow {
  readonly seq_id: number
  readonly workspace_id: string
  readonly title: string
  readonly caption: string
  readonly series_names: string
  readonly axis_labels: string
  readonly headers: string
  readonly cells: string
  readonly summary: string
  readonly page_context: string
  readonly doc_metadata?: string
  readonly text: string
}

interface RawFtsHitRow {
  readonly doc_id: string
  readonly title: string
  readonly caption: string
  readonly series_names: string
  readonly cells: string
  readonly page_context: string
  readonly bm25_score: number
}

export function parseOffsetCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  const n = Number(cursor)
  return Number.isInteger(n) && n >= 0 ? n : 0
}

export function hasFtsDocMetadataColumn(db: BetterSqlite3.Database, ftsTable: string): boolean {
  const cols = db.pragma(`table_info("${ftsTable}")`) as { readonly name: string }[]
  return cols.some((c) => c.name === "doc_metadata")
}

export function deleteFtsRowInTx(db: BetterSqlite3.Database, ftsTable: string, oldRow: ExistingDocRow): void {
  if (hasFtsDocMetadataColumn(db, ftsTable)) {
    db.prepare(
      `INSERT INTO "${ftsTable}"(
         "${ftsTable}", rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text
       ) VALUES('delete', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      oldRow.seq_id, oldRow.title, oldRow.caption, oldRow.series_names, oldRow.axis_labels,
      oldRow.headers, oldRow.cells, oldRow.summary, oldRow.page_context, oldRow.doc_metadata ?? "", oldRow.text,
    )
    return
  }
  db.prepare(
    `INSERT INTO "${ftsTable}"(
       "${ftsTable}", rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, text
     ) VALUES('delete', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    oldRow.seq_id, oldRow.title, oldRow.caption, oldRow.series_names, oldRow.axis_labels,
    oldRow.headers, oldRow.cells, oldRow.summary, oldRow.page_context, oldRow.text,
  )
}

export function insertFtsRowInTx(
  db: BetterSqlite3.Database,
  params: { readonly ftsTable: string; readonly seqId: number | bigint; readonly doc: IndexDoc },
): void {
  const { ftsTable, seqId, doc } = params
  if (hasFtsDocMetadataColumn(db, ftsTable)) {
    db.prepare(
      `INSERT INTO "${ftsTable}"(
         rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      seqId, doc.title, doc.caption ?? "", doc.seriesNames ?? "", doc.axisLabels ?? "",
      doc.headers ?? "", doc.cells ?? "", doc.summary ?? "", doc.pageContext ?? "", doc.docMetadata ?? "", doc.text,
    )
    return
  }
  db.prepare(
    `INSERT INTO "${ftsTable}"(
       rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, text
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seqId, doc.title, doc.caption ?? "", doc.seriesNames ?? "", doc.axisLabels ?? "",
    doc.headers ?? "", doc.cells ?? "", doc.summary ?? "", doc.pageContext ?? "", doc.text,
  )
}

export function writeVectorRowInTx(
  db: BetterSqlite3.Database,
  vecTable: string,
  params: { readonly docId: Id<"itv">; readonly workspaceId: Id<"ws">; readonly kind: "chart" | "table"; readonly vector: Float32Array },
): void {
  db.prepare(`DELETE FROM "${vecTable}" WHERE doc_id = ?`).run(params.docId)
  db.prepare(`INSERT INTO "${vecTable}"(doc_id, workspace_id, kind, embedding, embedding_q) VALUES (?, ?, ?, ?, vec_int8(?))`).run(
    params.docId, params.workspaceId, params.kind, params.vector, quantizeInt8(params.vector),
  )
}

export function updateSearchDocInTx(db: BetterSqlite3.Database, seqId: number, doc: IndexDoc): void {
  db.prepare(
    `UPDATE search_doc SET
       workspace_id = ?, corpus_id = ?, document_id = ?, document_version_id = ?, item_id = ?,
       kind = ?, series_id = ?, edition_period = ?, publisher_id = ?,
       title = ?, caption = ?, series_names = ?, axis_labels = ?, headers = ?, cells = ?,
       summary = ?, page_context = ?, doc_metadata = ?, text = ?,
       has_vector = CASE WHEN ? = 1 THEN 1 ELSE has_vector END
     WHERE seq_id = ?`,
  ).run(
    doc.workspaceId, doc.corpusId, doc.documentId, doc.documentVersionId, doc.itemId,
    doc.kind, doc.seriesId ?? null, doc.editionPeriod ?? null, doc.publisherId ?? null,
    doc.title, doc.caption ?? "", doc.seriesNames ?? "", doc.axisLabels ?? "",
    doc.headers ?? "", doc.cells ?? "", doc.summary ?? "", doc.pageContext ?? "",
    doc.docMetadata ?? "", doc.text, doc.vector ? 1 : 0, seqId,
  )
}

export function insertSearchDocInTx(db: BetterSqlite3.Database, generation: number, doc: IndexDoc): number | bigint {
  const info = db.prepare(
    `INSERT INTO search_doc (
       generation, doc_id, workspace_id, corpus_id, document_id, document_version_id, item_id,
       kind, series_id, edition_period, publisher_id,
       title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text, has_vector
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    generation, doc.docId, doc.workspaceId, doc.corpusId, doc.documentId,
    doc.documentVersionId, doc.itemId, doc.kind, doc.seriesId ?? null, doc.editionPeriod ?? null,
    doc.publisherId ?? null, doc.title, doc.caption ?? "", doc.seriesNames ?? "",
    doc.axisLabels ?? "", doc.headers ?? "", doc.cells ?? "", doc.summary ?? "",
    doc.pageContext ?? "", doc.docMetadata ?? "", doc.text, doc.vector ? 1 : 0,
  )
  return info.lastInsertRowid
}

function detectMatchedFields(row: RawFtsHitRow, qTokens: readonly string[]): readonly MatchedField[] {
  const matched: MatchedField[] = []
  const check = (val: string, field: MatchedField): void => {
    const lower = val.toLowerCase()
    if (qTokens.some((t) => lower.includes(t))) matched.push(field)
  }
  check(row.title, "title")
  check(row.caption, "caption")
  check(row.cells, "cells")
  check(row.series_names, "series")
  check(row.page_context, "pageContext")
  return matched
}

function appendInFilter(clauses: string[], args: unknown[], field: { readonly col: string; readonly vals?: readonly string[] }): void {
  if (!field.vals || field.vals.length === 0) return
  clauses.push(`${field.col} IN (${field.vals.map(() => "?").join(", ")})`)
  args.push(...field.vals)
}

function appendStrictInFilter(
  clauses: string[],
  args: unknown[],
  field: { readonly col: string; readonly vals?: readonly string[] },
): void {
  if (field.vals === undefined) return
  if (field.vals.length === 0) {
    clauses.push("1 = 0")
    return
  }
  clauses.push(`${field.col} IN (${field.vals.map(() => "?").join(", ")})`)
  args.push(...field.vals)
}

function buildFilterSql(filter: IndexFilter, alias: string): { readonly sql: string; readonly args: unknown[] } {
  const clauses: string[] = [`${alias}.workspace_id = ?`]
  const args: unknown[] = [filter.workspaceId]
  appendInFilter(clauses, args, { col: `${alias}.kind`, vals: filter.kinds })
  appendInFilter(clauses, args, { col: `${alias}.document_id`, vals: filter.documentIds })
  appendStrictInFilter(clauses, args, { col: `${alias}.document_version_id`, vals: filter.documentVersionIds })
  appendInFilter(clauses, args, { col: `${alias}.series_id`, vals: filter.seriesIds })
  appendInFilter(clauses, args, { col: `${alias}.publisher_id`, vals: filter.publisherIds })
  const date = `${alias}.edition_period`
  const unknown = filter.editionPeriod?.includeUndated ? `${date} is null or ` : ""
  if (filter.editionPeriod?.from) {
    clauses.push(`(${unknown}${date} >= ?)`)
    args.push(filter.editionPeriod.from)
  }
  if (filter.editionPeriod?.to) {
    clauses.push(`(${unknown}${date} <= ?)`)
    args.push(filter.editionPeriod.to)
  }
  return { sql: clauses.join(" AND "), args }
}

export function runSqliteTextQuery(
  db: BetterSqlite3.Database,
  generation: number,
  q: { readonly text: string; readonly operator?: "AND" | "OR"; readonly filter: IndexFilter; readonly limit: number; readonly cursor?: string },
): { readonly candidates: readonly Candidate[]; readonly nextCursor: string | null; readonly totalExact: number } {
  const ftsExpr = ftsQuery(q.text, q.operator ?? "AND")
  if (!ftsExpr) return { candidates: [], nextCursor: null, totalExact: 0 }
  const reg = db
    .prepare("SELECT table_name FROM search_fts_registry WHERE generation = ? AND workspace_id = ?")
    .get(generation, q.filter.workspaceId) as { readonly table_name: string } | undefined
  if (!reg) return { candidates: [], nextCursor: null, totalExact: 0 }

  const ftsTable = reg.table_name
  const filterSql = buildFilterSql(q.filter, "d")
  const offset = parseOffsetCursor(q.cursor)
  const qTokens = tokenizeFtsInput(q.text).map((t) => t.toLowerCase())

  const totalExact = (
    db.prepare(`SELECT COUNT(*) AS n FROM "${ftsTable}" f JOIN search_doc d ON d.seq_id = f.rowid WHERE "${ftsTable}" MATCH ? AND d.generation = ? AND ${filterSql.sql}`)
      .get(ftsExpr, generation, ...filterSql.args) as { readonly n: number }
  ).n

  const bm25Weights = (hasFtsDocMetadataColumn(db, ftsTable) ? FTS_BM25_WEIGHTS_V2 : FTS_BM25_WEIGHTS_V1).join(", ")
  const rows = db.prepare(
    `SELECT d.doc_id, d.title, d.caption, d.series_names, d.cells, d.page_context,
            -bm25("${ftsTable}", ${bm25Weights}) AS bm25_score
     FROM "${ftsTable}" f JOIN search_doc d ON d.seq_id = f.rowid
     WHERE "${ftsTable}" MATCH ? AND d.generation = ? AND ${filterSql.sql}
     ORDER BY bm25_score DESC, d.doc_id ASC LIMIT ? OFFSET ?`,
  ).all(ftsExpr, generation, ...filterSql.args, q.limit + 1, offset) as RawFtsHitRow[]

  const hasMore = rows.length > q.limit
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows
  return {
    candidates: pageRows.map((r, idx) => ({
      docId: r.doc_id as Id<"itv">,
      rank: offset + idx + 1,
      score: Math.round(r.bm25_score * 1e9) / 1e9,
      arm: "text" as const,
      matchedFields: detectMatchedFields(r, qTokens),
    })),
    nextCursor: hasMore ? String(offset + pageRows.length) : null,
    totalExact,
  }
}

export function readSqliteIndexStats(
  db: BetterSqlite3.Database,
  params: { readonly generation: number; readonly isMemory: boolean; readonly dbPath: string },
): { readonly docs: number; readonly vectors: number; readonly bytes: number | null } {
  const docs = (db.prepare("SELECT COUNT(*) AS n FROM search_doc WHERE generation = ?").get(params.generation) as { readonly n: number }).n
  const vectors = (db.prepare("SELECT COUNT(*) AS n FROM search_doc WHERE generation = ? AND has_vector = 1").get(params.generation) as { readonly n: number }).n
  let bytes: number | null = null
  if (!params.isMemory) {
    try {
      bytes = statSync(/*turbopackIgnore: true*/ params.dbPath).size
    } catch {
      bytes = null
    }
  }
  return { docs, vectors, bytes }
}
