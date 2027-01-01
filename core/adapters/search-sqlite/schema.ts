import type BetterSqlite3 from "better-sqlite3"

import {
  ftsColumnsForRecipe,
  LEGACY_FIELD_RECIPE,
  SHIPPED_FIELD_RECIPE,
} from "../../domain/search/field-recipe"
import {
  formatFts5TokenizeClause,
  LEGACY_FTS_TOKENIZER,
  SHIPPED_FTS_TOKENIZER,
} from "../../domain/search/tokenizer"
import { configureSqliteConnection } from "../sqlite-pragmas"

const SAFE_IDENT_RE = /^[A-Za-z0-9_-]{1,80}$/

export function assertSafeIdent(value: string, label: string): string {
  if (!SAFE_IDENT_RE.test(value)) {
    throw new RangeError(`Invalid ${label} identifier for index table: "${value}"`)
  }
  return value
}

export function sanitizeIdentPart(value: string): string {
  return assertSafeIdent(value, "index").replaceAll("-", "_")
}

export function workspaceNamespace(corpusId: string, workspaceId: string, generation: number): string {
  assertSafeIdent(corpusId, "corpusId")
  assertSafeIdent(workspaceId, "workspaceId")
  return `cs-${corpusId}-${workspaceId}-g${String(generation)}`
}

export function ftsTableNameForWorkspace(corpusId: string, workspaceId: string, generation: number): string {
  const c = sanitizeIdentPart(corpusId)
  const w = sanitizeIdentPart(workspaceId)
  return `doc_fts_cs_${c}_${w}_g${String(generation)}`
}

export function ftsViewNameForWorkspace(corpusId: string, workspaceId: string, generation: number): string {
  const c = sanitizeIdentPart(corpusId)
  const w = sanitizeIdentPart(workspaceId)
  return `doc_v_cs_${c}_${w}_g${String(generation)}`
}

export function vecTableNameForGeneration(generation: number): string {
  if (!Number.isInteger(generation) || generation <= 0) {
    throw new RangeError(`Invalid index generation: ${String(generation)}`)
  }
  return `vec_g${String(generation)}`
}

export function applyIndexPragmas(
  db: BetterSqlite3.Database,
  opts: {
    readonly isMemory: boolean
    readonly busyTimeoutMs: number
    readonly openBusyTimeoutMs?: number
    readonly synchronous?: "NORMAL" | "FULL"
  },
): void {
  configureSqliteConnection(db, {
    wal: !opts.isMemory,
    synchronous: opts.synchronous ?? "NORMAL",
    trustedSchema: false,
    busyTimeoutMs: opts.busyTimeoutMs,
    openBusyTimeoutMs: opts.openBusyTimeoutMs,
  })
}

export function ensureBaseIndexSchema(db: BetterSqlite3.Database): void {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        corpus_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS search_generation_meta (
        generation INTEGER PRIMARY KEY,
        namespace TEXT NOT NULL,
        corpus_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        model_fingerprint TEXT NOT NULL,
        tokenizer TEXT NOT NULL DEFAULT '${LEGACY_FTS_TOKENIZER.tokenizer}',
        field_recipe TEXT NOT NULL DEFAULT '${LEGACY_FIELD_RECIPE}',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS search_doc (
        seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
        generation INTEGER NOT NULL,
        doc_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        corpus_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        document_version_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        series_id TEXT,
        edition_period TEXT,
        publisher_id TEXT,
        title TEXT NOT NULL,
        caption TEXT NOT NULL DEFAULT '',
        series_names TEXT NOT NULL DEFAULT '',
        axis_labels TEXT NOT NULL DEFAULT '',
        headers TEXT NOT NULL DEFAULT '',
        cells TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        page_context TEXT NOT NULL DEFAULT '',
        doc_metadata TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        has_vector INTEGER NOT NULL DEFAULT 0,
        UNIQUE (generation, doc_id)
      );
      CREATE INDEX IF NOT EXISTS search_doc_ws_gen ON search_doc (generation, workspace_id, doc_id);
      CREATE INDEX IF NOT EXISTS search_doc_ws_gen_ver ON search_doc (generation, workspace_id, document_version_id);
      CREATE TABLE IF NOT EXISTS search_fts_registry (
        generation INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        table_name TEXT NOT NULL,
        view_name TEXT NOT NULL,
        PRIMARY KEY (generation, workspace_id)
      );
    `)
  }).immediate()
}

export function hasGenerationMetaTokenizerColumn(db: BetterSqlite3.Database): boolean {
  const cols = db.pragma("table_info(search_generation_meta)") as { readonly name: string }[]
  return cols.some((c) => c.name === "tokenizer")
}

export function ensureGenerationMetaTokenizerColumn(db: BetterSqlite3.Database): void {
  if (hasGenerationMetaTokenizerColumn(db)) return
  db.exec(
    `ALTER TABLE search_generation_meta ADD COLUMN tokenizer TEXT NOT NULL DEFAULT '${LEGACY_FTS_TOKENIZER.tokenizer}'`,
  )
}

export function hasGenerationMetaFieldRecipeColumn(db: BetterSqlite3.Database): boolean {
  const cols = db.pragma("table_info(search_generation_meta)") as { readonly name: string }[]
  return cols.some((c) => c.name === "field_recipe")
}

export function ensureGenerationMetaFieldRecipeColumn(db: BetterSqlite3.Database): void {
  if (hasGenerationMetaFieldRecipeColumn(db)) return
  db.exec(
    `ALTER TABLE search_generation_meta ADD COLUMN field_recipe TEXT NOT NULL DEFAULT '${LEGACY_FIELD_RECIPE}'`,
  )
}

function hasSearchDocMetadataColumn(db: BetterSqlite3.Database): boolean {
  const cols = db.pragma("table_info(search_doc)") as { readonly name: string }[]
  return cols.some((c) => c.name === "doc_metadata")
}

export function ensureSearchDocMetadataColumn(db: BetterSqlite3.Database): void {
  if (hasSearchDocMetadataColumn(db)) return
  db.exec(`ALTER TABLE search_doc ADD COLUMN doc_metadata TEXT NOT NULL DEFAULT ''`)
}

export function ensureSearchDocVersionIndex(db: BetterSqlite3.Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS search_doc_ws_gen_ver ON search_doc (generation, workspace_id, document_version_id)`)
}

export function ensureWorkspaceFtsTables(
  db: BetterSqlite3.Database,
  params: {
    readonly corpusId: string
    readonly workspaceId: string
    readonly generation: number
    readonly tokenizer?: string
    readonly fieldRecipe?: string
  },
): { readonly ftsTable: string; readonly viewName: string } {
  const ftsTable = ftsTableNameForWorkspace(params.corpusId, params.workspaceId, params.generation)
  const viewName = ftsViewNameForWorkspace(params.corpusId, params.workspaceId, params.generation)
  const wsLiteral = assertSafeIdent(params.workspaceId, "workspaceId")
  const tokenizeClause = formatFts5TokenizeClause(params.tokenizer ?? SHIPPED_FTS_TOKENIZER.tokenizer)
  const columns = ftsColumnsForRecipe(params.fieldRecipe ?? SHIPPED_FIELD_RECIPE)
  const colList = columns.join(", ")

  db.exec(`
    CREATE VIEW IF NOT EXISTS "${viewName}" AS
      SELECT seq_id, ${colList}
      FROM search_doc
      WHERE generation = ${String(params.generation)} AND workspace_id = '${wsLiteral}';
    CREATE VIRTUAL TABLE IF NOT EXISTS "${ftsTable}" USING fts5(
      ${colList},
      content='${viewName}',
      content_rowid='seq_id',
      ${tokenizeClause}
    );
  `)

  db.prepare(
    `INSERT OR IGNORE INTO search_fts_registry (generation, workspace_id, table_name, view_name)
     VALUES (?, ?, ?, ?)`,
  ).run(params.generation, params.workspaceId, ftsTable, viewName)

  return { ftsTable, viewName }
}

export function ensureVecTable(
  db: BetterSqlite3.Database,
  generation: number,
  dims: number,
): string {
  if (!Number.isInteger(dims) || dims <= 0) {
    throw new RangeError(`Invalid vector dims: ${String(dims)}`)
  }
  const vecTable = vecTableNameForGeneration(generation)
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS "${vecTable}" USING vec0(
      doc_id TEXT PRIMARY KEY,
      workspace_id TEXT PARTITION KEY,
      kind TEXT,
      embedding FLOAT[${String(dims)}] distance_metric=cosine,
      embedding_q INT8[${String(dims)}] distance_metric=l2,
      chunk_size=256
    );
  `)
  return vecTable
}
