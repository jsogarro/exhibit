import type BetterSqlite3 from "better-sqlite3"

import { IndexDimensionError, type IndexDoc, type SearchIndex } from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { SHIPPED_FIELD_RECIPE } from "../../domain/search/field-recipe"
import { SHIPPED_FTS_TOKENIZER } from "../../domain/search/tokenizer"
import { dropGenerationTables, listDocIdsPage, openIndexDatabase } from "./lifecycle"
import {
  checkGenerationNeedsRebuild,
  deleteFtsRowInTx,
  ensureIndexGenerationTables,
  insertFtsRowInTx,
  insertSearchDocInTx,
  parseOffsetCursor,
  readGenerationEmbedSpec,
  readGenerationFieldRecipe,
  readGenerationTokenizer,
  readSqliteIndexStats,
  runSqliteTextQuery,
  updateSearchDocInTx,
  validateIndexMeta,
  writeVectorRowInTx,
  type ExistingDocRow,
} from "./ops"
import {
  ensureSearchDocMetadataColumn,
  ensureWorkspaceFtsTables,
  ftsTableNameForWorkspace,
  vecTableNameForGeneration,
} from "./schema"
import {
  deletePageSpansByVersionsBatch,
  listSqlitePageSpanVersions,
  runSqlitePageSpanQuery,
  upsertPageSpansBatch,
} from "./page-spans"
import { createVectorWorkerClient, type VectorWorkerClient } from "./vector-client"
import { executeVectorQueryOnDb } from "./vector-worker"

export { ftsTableNameForWorkspace, vecTableNameForGeneration, workspaceNamespace } from "./schema"

export type IndexWriteStatementStage = "after_search_doc" | "after_fts" | "after_vec"

export interface CreateSqliteSearchIndexOptions {
  readonly dbPath: string
  readonly corpusId: string
  readonly generation: number
  readonly dims: number
  readonly modelFingerprint: string
  readonly expectedDims?: number
  readonly expectedModelFingerprint?: string
  readonly adoptExistingGenerationSpec?: boolean
  readonly tokenizer?: string
  readonly fieldRecipe?: string
  readonly role?: "web" | "worker"
  readonly busyTimeoutMs?: number
  readonly useWorkerThread?: boolean
  readonly vectorTimeoutMs?: number
  readonly vectorWorkerLatchForTest?: SharedArrayBuffer
  readonly onStatementForTest?: (stage: IndexWriteStatementStage) => void
}

export interface SqliteSearchIndex extends SearchIndex {
  inspectPragmas(): { readonly journalMode: string; readonly busyTimeout: number; readonly trustedSchema: number }
  close(): Promise<void>
}

function upsertSingleDoc(
  db: BetterSqlite3.Database,
  options: CreateSqliteSearchIndexOptions,
  doc: IndexDoc,
): void {
  const vecTable = vecTableNameForGeneration(options.generation)
  const existing = db
    .prepare(
      `SELECT seq_id, workspace_id, title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text
       FROM search_doc WHERE generation = ? AND doc_id = ?`,
    )
    .get(options.generation, doc.docId) as ExistingDocRow | undefined

  const ftsTable = ftsTableNameForWorkspace(options.corpusId, doc.workspaceId, options.generation)
  let seqId: number | bigint
  if (existing) {
    const oldFtsTable = ftsTableNameForWorkspace(options.corpusId, existing.workspace_id, options.generation)
    deleteFtsRowInTx(db, oldFtsTable, existing)
    updateSearchDocInTx(db, existing.seq_id, doc)
    seqId = existing.seq_id
  } else {
    seqId = insertSearchDocInTx(db, options.generation, doc)
  }
  options.onStatementForTest?.("after_search_doc")
  insertFtsRowInTx(db, { ftsTable, seqId, doc })
  options.onStatementForTest?.("after_fts")
  if (doc.vector) {
    writeVectorRowInTx(db, vecTable, {
      docId: doc.docId,
      workspaceId: doc.workspaceId,
      kind: doc.kind,
      vector: doc.vector,
    })
    options.onStatementForTest?.("after_vec")
  }
}

function deleteDocsInTx(
  db: BetterSqlite3.Database,
  options: CreateSqliteSearchIndexOptions,
  docIds: readonly Id<"itv">[],
): number {
  ensureSearchDocMetadataColumn(db)
  const vecTable = vecTableNameForGeneration(options.generation)
  const tx = db.transaction((ids: readonly Id<"itv">[]): number => {
    let deleted = 0
    for (const docId of ids) {
      const existing = db
        .prepare(
          `SELECT seq_id, workspace_id, title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text
           FROM search_doc WHERE generation = ? AND doc_id = ?`,
        )
        .get(options.generation, docId) as ExistingDocRow | undefined
      if (!existing) continue
      deleteFtsRowInTx(db, ftsTableNameForWorkspace(options.corpusId, existing.workspace_id, options.generation), existing)
      db.prepare(`DELETE FROM "${vecTable}" WHERE doc_id = ?`).run(docId)
      deleted += db.prepare("DELETE FROM search_doc WHERE seq_id = ?").run(existing.seq_id).changes
    }
    return deleted
  })
  return tx(docIds)
}

function setVectorsInTx(
  db: BetterSqlite3.Database,
  options: CreateSqliteSearchIndexOptions,
  items: readonly { readonly docId: Id<"itv">; readonly workspaceId: Id<"ws">; readonly kind?: "chart" | "table"; readonly vector: Float32Array }[],
): void {
  const vecTable = vecTableNameForGeneration(options.generation)
  for (const item of items) if (item.vector.length !== options.dims) throw new IndexDimensionError(options.dims, item.vector.length)
  db.transaction(() => {
    for (const item of items) {
      const existing = db.prepare("SELECT kind FROM search_doc WHERE generation = ? AND doc_id = ?").get(options.generation, item.docId) as { readonly kind: "chart" | "table" } | undefined
      if (!existing) continue
      writeVectorRowInTx(db, vecTable, { docId: item.docId, workspaceId: item.workspaceId, kind: item.kind ?? existing.kind, vector: item.vector })
      db.prepare("UPDATE search_doc SET has_vector = 1 WHERE generation = ? AND doc_id = ?").run(options.generation, item.docId)
    }
  })()
}

function upsertBatchWithFts(
  db: BetterSqlite3.Database,
  options: CreateSqliteSearchIndexOptions,
  params: { readonly docs: readonly IndexDoc[]; readonly ensuredWorkspaces: Set<string>; readonly tokenizer: string; readonly fieldRecipe: string },
): number {
  ensureSearchDocMetadataColumn(db)
  const effectiveTokenizer = readGenerationTokenizer(db, options.generation) ?? params.tokenizer
  const effectiveFieldRecipe = readGenerationFieldRecipe(db, options.generation) ?? params.fieldRecipe
  const ensureWs = (wsId: string): void => {
    if (params.ensuredWorkspaces.has(wsId)) return
    ensureWorkspaceFtsTables(db, {
      corpusId: options.corpusId,
      workspaceId: wsId,
      generation: options.generation,
      tokenizer: effectiveTokenizer,
      fieldRecipe: effectiveFieldRecipe,
    })
    params.ensuredWorkspaces.add(wsId)
  }
  const prevStmt = db.prepare("SELECT workspace_id FROM search_doc WHERE generation = ? AND doc_id = ?")
  for (const doc of params.docs) {
    if (doc.vector && doc.vector.length !== options.dims) throw new IndexDimensionError(options.dims, doc.vector.length)
    ensureWs(doc.workspaceId)
    const prev = prevStmt.get(options.generation, doc.docId) as { readonly workspace_id: string } | undefined
    if (prev) ensureWs(prev.workspace_id)
  }
  const upsertSingleDocInTx = (doc: IndexDoc): void => { upsertSingleDoc(db, options, doc) }
  const tx = db.transaction((batch: readonly IndexDoc[]) => {
    for (const doc of batch) {
      upsertSingleDocInTx(doc)
    }
  })
  tx(params.docs)
  return params.docs.length
}

export function createSqliteSearchIndex(options: CreateSqliteSearchIndexOptions): SqliteSearchIndex {
  const { db, isMemory, busyTimeoutMs } = openIndexDatabase(options)
  const adopted = options.adoptExistingGenerationSpec ? readGenerationEmbedSpec(db, options.generation) : null
  const effectiveOptions: CreateSqliteSearchIndexOptions = adopted
    ? { ...options, dims: adopted.dims, modelFingerprint: adopted.modelFingerprint }
    : options
  const expectedDims = options.expectedDims ?? options.dims
  const expectedModelFingerprint = options.expectedModelFingerprint ?? options.modelFingerprint
  const namespace = `cs-${effectiveOptions.corpusId}-g${String(effectiveOptions.generation)}`
  const vecTable = vecTableNameForGeneration(effectiveOptions.generation)
  const tokenizer = effectiveOptions.tokenizer ?? SHIPPED_FTS_TOKENIZER.tokenizer
  const fieldRecipe = effectiveOptions.fieldRecipe ?? SHIPPED_FIELD_RECIPE
  const useWorker = (effectiveOptions.useWorkerThread ?? !isMemory) && !isMemory
  const vectorTimeoutMs = effectiveOptions.vectorTimeoutMs ?? 5_000
  const ensuredWorkspaces = new Set<string>()
  const ensuredPageWorkspaces = new Set<string>()
  let vectorClient: VectorWorkerClient | null = null

  const getWorker = (): VectorWorkerClient => {
    vectorClient ??= createVectorWorkerClient()
    return vectorClient
  }

  return {
    info: {
      engine: "sqlite-vec", namespace, corpusId: effectiveOptions.corpusId, generation: effectiveOptions.generation,
      dims: effectiveOptions.dims, modelFingerprint: effectiveOptions.modelFingerprint, tokenizer, fieldRecipe,
      capabilities: { text: true, vector: true, image: false, nativeHybrid: false },
    },
    inspectPragmas: () => ({
      journalMode: String(db.pragma("journal_mode", { simple: true })).toLowerCase(),
      busyTimeout: Number(db.pragma("busy_timeout", { simple: true })),
      trustedSchema: Number(db.pragma("trusted_schema", { simple: true })),
    }),
    async ensure() { validateIndexMeta(db, effectiveOptions); ensureIndexGenerationTables(db, { ...effectiveOptions, namespace, tokenizer, fieldRecipe, vecTable }); await Promise.resolve() },
    async upsert(docs) { validateIndexMeta(db, effectiveOptions); return await Promise.resolve({ written: upsertBatchWithFts(db, effectiveOptions, { docs, ensuredWorkspaces, tokenizer, fieldRecipe }) }) },
    async setVectors(items) { validateIndexMeta(db, effectiveOptions); setVectorsInTx(db, effectiveOptions, items); await Promise.resolve() },
    async deleteDocs(docIds) { validateIndexMeta(db, effectiveOptions); return docIds.length === 0 ? { deleted: 0 } : await Promise.resolve({ deleted: deleteDocsInTx(db, effectiveOptions, docIds) }) },
    queryText: (q) => Promise.resolve(runSqliteTextQuery(db, effectiveOptions.generation, q)),
    async queryVector(q) {
      if (q.vector.length !== effectiveOptions.dims) throw new IndexDimensionError(effectiveOptions.dims, q.vector.length)
      if (q.arm === "image") return { candidates: [], nextCursor: null }
      const offset = parseOffsetCursor(q.cursor)
      const res = useWorker
        ? await getWorker().query({ dbPath: effectiveOptions.dbPath, generation: effectiveOptions.generation, vector: q.vector, filter: q.filter, limit: q.limit, offset, busyTimeoutMs, timeoutMs: vectorTimeoutMs, latch: effectiveOptions.vectorWorkerLatchForTest })
        : executeVectorQueryOnDb(db, { generation: effectiveOptions.generation, vector: q.vector, filter: q.filter, limit: q.limit, offset })
      return { candidates: res.candidates, nextCursor: res.hasMore ? String(offset + res.candidates.length) : null }
    },
    listDocIds: (cursor, limit = 100) => Promise.resolve(listDocIdsPage(db, { generation: effectiveOptions.generation, cursor, limit })),
    stats: () => Promise.resolve(readSqliteIndexStats(db, { generation: effectiveOptions.generation, isMemory, dbPath: effectiveOptions.dbPath })),
    async upsertPageSpans(spans) {
      validateIndexMeta(db, effectiveOptions)
      return await Promise.resolve({
        written: upsertPageSpansBatch(db, {
          corpusId: effectiveOptions.corpusId,
          generation: effectiveOptions.generation,
          tokenizer,
          spans,
          ensuredWorkspaces: ensuredPageWorkspaces,
        }),
      })
    },
    async deletePageSpansByVersions(workspaceId, documentVersionIds) {
      validateIndexMeta(db, effectiveOptions)
      return await Promise.resolve({
        deleted: deletePageSpansByVersionsBatch(db, {
          corpusId: effectiveOptions.corpusId,
          generation: effectiveOptions.generation,
          workspaceId,
          documentVersionIds,
        }),
      })
    },
    queryPageSpans: (q) => Promise.resolve(runSqlitePageSpanQuery(db, effectiveOptions.generation, q)),
    listPageSpanVersions: (workspaceId) =>
      Promise.resolve(listSqlitePageSpanVersions(db, effectiveOptions.generation, workspaceId)),
    needsRebuild: () =>
      Promise.resolve(
        checkGenerationNeedsRebuild(db, effectiveOptions.generation, {
          tokenizer,
          fieldRecipe,
          dims: expectedDims,
          modelFingerprint: expectedModelFingerprint,
        }),
      ),
    async drop(confirm) {
      validateIndexMeta(db, effectiveOptions)
      if (confirm.namespace !== namespace) throw new Error(`Namespace mismatch on drop: expected "${namespace}", got "${confirm.namespace}"`)
      dropGenerationTables(db, effectiveOptions.generation, vecTable)
      ensuredWorkspaces.clear()
      ensuredPageWorkspaces.clear()
      await Promise.resolve()
    },
    async close() { if (vectorClient) { await vectorClient.close(); vectorClient = null } db.close() },
  }
}
