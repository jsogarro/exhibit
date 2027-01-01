import type BetterSqlite3 from "better-sqlite3"

import type { PageSpanVersionEntry } from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { formatFts5TokenizeClause, SHIPPED_FTS_TOKENIZER } from "../../domain/search/tokenizer"
import { assertSafeIdent, sanitizeIdentPart } from "./schema"

export function pageFtsTableNameForWorkspace(corpusId: string, workspaceId: string, generation: number): string {
  return `page_fts_cs_${sanitizeIdentPart(corpusId)}_${sanitizeIdentPart(workspaceId)}_g${String(generation)}`
}

export function pageFtsViewNameForWorkspace(corpusId: string, workspaceId: string, generation: number): string {
  return `page_v_cs_${sanitizeIdentPart(corpusId)}_${sanitizeIdentPart(workspaceId)}_g${String(generation)}`
}

export function ensurePageSpanBaseSchema(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_page_span (
      seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
      generation INTEGER NOT NULL,
      span_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      corpus_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      document_version_id TEXT NOT NULL,
      page_no INTEGER NOT NULL,
      span_index INTEGER NOT NULL,
      text_sha256 TEXT NOT NULL,
      norm_start INTEGER NOT NULL,
      norm_end INTEGER NOT NULL,
      orig_start INTEGER NOT NULL,
      orig_end INTEGER NOT NULL,
      offset_map_json TEXT NOT NULL,
      text TEXT NOT NULL,
      injection_suspect INTEGER NOT NULL DEFAULT 0,
      UNIQUE (generation, workspace_id, document_version_id, page_no, text_sha256, norm_start, norm_end),
      UNIQUE (generation, span_id)
    );
    CREATE INDEX IF NOT EXISTS search_page_span_ws_ver
      ON search_page_span (generation, workspace_id, document_version_id, page_no);
    CREATE TABLE IF NOT EXISTS search_page_fts_registry (
      generation INTEGER NOT NULL,
      workspace_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      view_name TEXT NOT NULL,
      PRIMARY KEY (generation, workspace_id)
    );
  `)
}

export function ensureWorkspacePageFtsTables(
  db: BetterSqlite3.Database,
  params: { readonly corpusId: string; readonly workspaceId: string; readonly generation: number; readonly tokenizer?: string },
): { readonly ftsTable: string; readonly viewName: string } {
  const ftsTable = pageFtsTableNameForWorkspace(params.corpusId, params.workspaceId, params.generation)
  const viewName = pageFtsViewNameForWorkspace(params.corpusId, params.workspaceId, params.generation)
  const wsLiteral = assertSafeIdent(params.workspaceId, "workspaceId")
  const tokenizeClause = formatFts5TokenizeClause(params.tokenizer ?? SHIPPED_FTS_TOKENIZER.tokenizer)

  db.exec(`
    CREATE VIEW IF NOT EXISTS "${viewName}" AS
      SELECT seq_id, text
      FROM search_page_span
      WHERE generation = ${String(params.generation)} AND workspace_id = '${wsLiteral}';
    CREATE VIRTUAL TABLE IF NOT EXISTS "${ftsTable}" USING fts5(
      text,
      content='${viewName}',
      content_rowid='seq_id',
      ${tokenizeClause}
    );
  `)
  db.prepare(
    `INSERT OR IGNORE INTO search_page_fts_registry (generation, workspace_id, table_name, view_name)
     VALUES (?, ?, ?, ?)`,
  ).run(params.generation, params.workspaceId, ftsTable, viewName)
  return { ftsTable, viewName }
}

export function dropPageSpanGenerationTables(db: BetterSqlite3.Database, generation: number): void {
  const hasRegistry = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_page_fts_registry'").get(),
  )
  if (!hasRegistry) return
  const rows = db
    .prepare("SELECT table_name, view_name FROM search_page_fts_registry WHERE generation = ?")
    .all(generation) as { readonly table_name: string; readonly view_name: string }[]
  for (const row of rows) {
    db.exec(`DROP TABLE IF EXISTS "${row.table_name}"`)
    db.exec(`DROP VIEW IF EXISTS "${row.view_name}"`)
  }
  db.prepare("DELETE FROM search_page_fts_registry WHERE generation = ?").run(generation)
  db.prepare("DELETE FROM search_page_span WHERE generation = ?").run(generation)
}

export function listSqlitePageSpanVersions(
  db: BetterSqlite3.Database,
  generation: number,
  workspaceId: Id<"ws">,
): readonly PageSpanVersionEntry[] {
  ensurePageSpanBaseSchema(db)
  const rows = db
    .prepare(
      `SELECT document_version_id, page_no, text_sha256, COUNT(*) AS span_count
       FROM search_page_span
       WHERE generation = ? AND workspace_id = ?
       GROUP BY document_version_id, page_no, text_sha256
       ORDER BY document_version_id ASC, page_no ASC`,
    )
    .all(generation, workspaceId) as {
    readonly document_version_id: Id<"dv">
    readonly page_no: number
    readonly text_sha256: string
    readonly span_count: number
  }[]
  return rows.map((r) => ({
    documentVersionId: r.document_version_id,
    pageNo: r.page_no,
    textSha256: r.text_sha256,
    spanCount: r.span_count,
  }))
}
