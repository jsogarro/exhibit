import type BetterSqlite3 from "better-sqlite3"

import type {
  PageSpanCandidate,
  PageSpanDoc,
  PageSpanFilter,
  PageSpanOffsetRun,
} from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { ftsQuery } from "../../domain/search/fts-query"
import { parseOffsetCursor } from "./ops-io"
import {
  dropPageSpanGenerationTables,
  ensurePageSpanBaseSchema,
  ensureWorkspacePageFtsTables,
  listSqlitePageSpanVersions,
  pageFtsTableNameForWorkspace,
} from "./page-spans-schema"

export {
  dropPageSpanGenerationTables,
  ensurePageSpanBaseSchema,
  ensureWorkspacePageFtsTables,
  listSqlitePageSpanVersions,
  pageFtsTableNameForWorkspace,
}

interface ExistingPageSpanRow {
  readonly seq_id: number
  readonly workspace_id: string
  readonly text: string
}

interface RawPageSpanHitRow {
  readonly span_id: string
  readonly document_id: string
  readonly document_version_id: string
  readonly page_no: number
  readonly span_index: number
  readonly text_sha256: string
  readonly norm_start: number
  readonly norm_end: number
  readonly orig_start: number
  readonly orig_end: number
  readonly offset_map_json: string
  readonly text: string
  readonly injection_suspect: number
  readonly bm25_score: number
}

function deletePageFtsRow(db: BetterSqlite3.Database, ftsTable: string, row: ExistingPageSpanRow): void {
  db.prepare(`INSERT INTO "${ftsTable}"("${ftsTable}", rowid, text) VALUES('delete', ?, ?)`).run(row.seq_id, row.text)
}

function upsertSingleSpan(
  db: BetterSqlite3.Database,
  meta: { readonly corpusId: string; readonly generation: number },
  span: PageSpanDoc,
): void {
  const existing = db
    .prepare("SELECT seq_id, workspace_id, text FROM search_page_span WHERE generation = ? AND span_id = ?")
    .get(meta.generation, span.spanId) as ExistingPageSpanRow | undefined
  const ftsTable = pageFtsTableNameForWorkspace(meta.corpusId, span.workspaceId, meta.generation)
  const offsetJson = JSON.stringify(span.offsetMap)
  const suspectFlag = span.injectionSuspect ? 1 : 0
  let seqId: number | bigint

  if (existing) {
    deletePageFtsRow(db, pageFtsTableNameForWorkspace(meta.corpusId, existing.workspace_id, meta.generation), existing)
    db.prepare(
      `UPDATE search_page_span SET
         workspace_id = ?, corpus_id = ?, document_id = ?, document_version_id = ?, page_no = ?,
         span_index = ?, text_sha256 = ?, norm_start = ?, norm_end = ?, orig_start = ?, orig_end = ?,
         offset_map_json = ?, text = ?, injection_suspect = ?
       WHERE seq_id = ?`,
    ).run(
      span.workspaceId, span.corpusId, span.documentId, span.documentVersionId, span.pageNo,
      span.spanIndex, span.textSha256, span.normStart, span.normEnd, span.origStart, span.origEnd,
      offsetJson, span.text, suspectFlag, existing.seq_id,
    )
    seqId = existing.seq_id
  } else {
    seqId = db
      .prepare(
        `INSERT INTO search_page_span (
           generation, span_id, workspace_id, corpus_id, document_id, document_version_id, page_no,
           span_index, text_sha256, norm_start, norm_end, orig_start, orig_end, offset_map_json, text, injection_suspect
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        meta.generation, span.spanId, span.workspaceId, span.corpusId, span.documentId, span.documentVersionId,
        span.pageNo, span.spanIndex, span.textSha256, span.normStart, span.normEnd, span.origStart, span.origEnd,
        offsetJson, span.text, suspectFlag,
      ).lastInsertRowid
  }
  db.prepare(`INSERT INTO "${ftsTable}"(rowid, text) VALUES (?, ?)`).run(seqId, span.text)
}

export function upsertPageSpansBatch(
  db: BetterSqlite3.Database,
  params: {
    readonly corpusId: string
    readonly generation: number
    readonly tokenizer: string
    readonly spans: readonly PageSpanDoc[]
    readonly ensuredWorkspaces: Set<string>
  },
): number {
  if (params.spans.length === 0) return 0
  ensurePageSpanBaseSchema(db)
  for (const span of params.spans) {
    if (params.ensuredWorkspaces.has(span.workspaceId)) continue
    ensureWorkspacePageFtsTables(db, {
      corpusId: params.corpusId,
      workspaceId: span.workspaceId,
      generation: params.generation,
      tokenizer: params.tokenizer,
    })
    params.ensuredWorkspaces.add(span.workspaceId)
  }
  const meta = { corpusId: params.corpusId, generation: params.generation }
  const tx = db.transaction((batch: readonly PageSpanDoc[]) => {
    for (const span of batch) upsertSingleSpan(db, meta, span)
  })
  tx(params.spans)
  return params.spans.length
}

export function deletePageSpansByVersionsBatch(
  db: BetterSqlite3.Database,
  params: {
    readonly corpusId: string
    readonly generation: number
    readonly workspaceId: Id<"ws">
    readonly documentVersionIds: readonly Id<"dv">[]
  },
): number {
  if (params.documentVersionIds.length === 0) return 0
  ensurePageSpanBaseSchema(db)
  const placeholders = params.documentVersionIds.map(() => "?").join(", ")
  const tx = db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT seq_id, workspace_id, text FROM search_page_span
         WHERE generation = ? AND workspace_id = ? AND document_version_id IN (${placeholders})`,
      )
      .all(params.generation, params.workspaceId, ...params.documentVersionIds) as ExistingPageSpanRow[]
    if (rows.length === 0) return 0
    const reg = db
      .prepare("SELECT table_name FROM search_page_fts_registry WHERE generation = ? AND workspace_id = ?")
      .get(params.generation, params.workspaceId) as { readonly table_name: string } | undefined
    if (reg) {
      for (const row of rows) deletePageFtsRow(db, reg.table_name, row)
    }
    return db
      .prepare(
        `DELETE FROM search_page_span
         WHERE generation = ? AND workspace_id = ? AND document_version_id IN (${placeholders})`,
      )
      .run(params.generation, params.workspaceId, ...params.documentVersionIds).changes
  })
  return tx()
}

function buildPageSpanFilterSql(filter: PageSpanFilter): { readonly sql: string; readonly args: unknown[] } {
  const clauses: string[] = ["s.workspace_id = ?"]
  const args: unknown[] = [filter.workspaceId]
  if (filter.documentVersionIds !== undefined) {
    if (filter.documentVersionIds.length === 0) {
      clauses.push("1 = 0")
    } else {
      clauses.push(`s.document_version_id IN (${filter.documentVersionIds.map(() => "?").join(", ")})`)
      args.push(...filter.documentVersionIds)
    }
  }
  if (filter.documentIds && filter.documentIds.length > 0) {
    clauses.push(`s.document_id IN (${filter.documentIds.map(() => "?").join(", ")})`)
    args.push(...filter.documentIds)
  }
  if (filter.pageNos && filter.pageNos.length > 0) {
    clauses.push(`s.page_no IN (${filter.pageNos.map(() => "?").join(", ")})`)
    args.push(...filter.pageNos)
  }
  return { sql: clauses.join(" AND "), args }
}

function mapRawPageSpanHit(r: RawPageSpanHitRow, rank: number): PageSpanCandidate {
  return {
    spanId: r.span_id,
    documentId: r.document_id as Id<"doc">,
    documentVersionId: r.document_version_id as Id<"dv">,
    pageNo: r.page_no,
    spanIndex: r.span_index,
    textSha256: r.text_sha256,
    normStart: r.norm_start,
    normEnd: r.norm_end,
    origStart: r.orig_start,
    origEnd: r.orig_end,
    offsetMap: JSON.parse(r.offset_map_json) as readonly PageSpanOffsetRun[],
    text: r.text,
    injectionSuspect: r.injection_suspect === 1,
    rank,
    score: Math.round(r.bm25_score * 1e9) / 1e9,
  }
}

export function runSqlitePageSpanQuery(
  db: BetterSqlite3.Database,
  generation: number,
  q: { readonly text: string; readonly operator?: "AND" | "OR"; readonly filter: PageSpanFilter; readonly limit: number; readonly cursor?: string },
): { readonly candidates: readonly PageSpanCandidate[]; readonly nextCursor: string | null; readonly totalExact: number } {
  if (q.filter.documentVersionIds?.length === 0) return { candidates: [], nextCursor: null, totalExact: 0 }
  const ftsExpr = ftsQuery(q.text, q.operator ?? "AND")
  if (!ftsExpr) return { candidates: [], nextCursor: null, totalExact: 0 }
  ensurePageSpanBaseSchema(db)
  const reg = db
    .prepare("SELECT table_name FROM search_page_fts_registry WHERE generation = ? AND workspace_id = ?")
    .get(generation, q.filter.workspaceId) as { readonly table_name: string } | undefined
  if (!reg) return { candidates: [], nextCursor: null, totalExact: 0 }

  const ftsTable = reg.table_name
  const filterSql = buildPageSpanFilterSql(q.filter)
  const offset = parseOffsetCursor(q.cursor)
  const totalExact = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM "${ftsTable}" f
         JOIN search_page_span s ON s.seq_id = f.rowid
         WHERE "${ftsTable}" MATCH ? AND s.generation = ? AND ${filterSql.sql}`,
      )
      .get(ftsExpr, generation, ...filterSql.args) as { readonly n: number }
  ).n

  const rows = db
    .prepare(
      `SELECT s.span_id, s.document_id, s.document_version_id, s.page_no, s.span_index,
              s.text_sha256, s.norm_start, s.norm_end, s.orig_start, s.orig_end,
              s.offset_map_json, s.text, s.injection_suspect, -bm25("${ftsTable}") AS bm25_score
       FROM "${ftsTable}" f JOIN search_page_span s ON s.seq_id = f.rowid
       WHERE "${ftsTable}" MATCH ? AND s.generation = ? AND ${filterSql.sql}
       ORDER BY bm25_score DESC, s.span_id ASC LIMIT ? OFFSET ?`,
    )
    .all(ftsExpr, generation, ...filterSql.args, q.limit + 1, offset) as RawPageSpanHitRow[]

  const hasMore = rows.length > q.limit
  const pageRows = hasMore ? rows.slice(0, q.limit) : rows
  return {
    candidates: pageRows.map((r, idx) => mapRawPageSpanHit(r, offset + idx + 1)),
    nextCursor: hasMore ? String(offset + pageRows.length) : null,
    totalExact,
  }
}
