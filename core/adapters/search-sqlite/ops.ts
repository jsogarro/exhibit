import type BetterSqlite3 from "better-sqlite3"

import {
  IndexDimensionError,
  IndexModelFingerprintError,
  IndexOwnershipError,
  type IndexRebuildCheck,
} from "../../application/ports/search-index"
import { LEGACY_FIELD_RECIPE, SHIPPED_FIELD_RECIPE } from "../../domain/search/field-recipe"
import { extractFts5TokenizerFromSql, LEGACY_FTS_TOKENIZER } from "../../domain/search/tokenizer"
import { hasFtsDocMetadataColumn } from "./ops-io"
import { ensurePageSpanBaseSchema } from "./page-spans"
import {
  ensureGenerationMetaFieldRecipeColumn,
  ensureGenerationMetaTokenizerColumn,
  ensureSearchDocMetadataColumn,
  ensureSearchDocVersionIndex,
  ensureVecTable,
  hasGenerationMetaFieldRecipeColumn,
  hasGenerationMetaTokenizerColumn,
  vecTableNameForGeneration,
} from "./schema"

export {
  deleteFtsRowInTx,
  insertFtsRowInTx,
  insertSearchDocInTx,
  parseOffsetCursor,
  readSqliteIndexStats,
  runSqliteTextQuery,
  updateSearchDocInTx,
  writeVectorRowInTx,
  type ExistingDocRow,
} from "./ops-io"

export function validateIndexMeta(
  db: BetterSqlite3.Database,
  meta: { readonly corpusId: string; readonly generation: number; readonly dims: number; readonly modelFingerprint: string },
): void {
  const owner = db.prepare("SELECT corpus_id FROM search_meta WHERE singleton = 1").get() as { readonly corpus_id: string } | undefined
  if (owner && owner.corpus_id !== meta.corpusId) throw new IndexOwnershipError(meta.corpusId, owner.corpus_id)
  const genMeta = db
    .prepare("SELECT corpus_id, dims, model_fingerprint FROM search_generation_meta WHERE generation = ?")
    .get(meta.generation) as { readonly corpus_id: string; readonly dims: number; readonly model_fingerprint: string } | undefined
  if (!genMeta) return
  if (genMeta.corpus_id !== meta.corpusId) throw new IndexOwnershipError(meta.corpusId, genMeta.corpus_id)
  if (genMeta.dims !== meta.dims) throw new IndexDimensionError(meta.dims, genMeta.dims)
  if (genMeta.model_fingerprint !== meta.modelFingerprint) {
    throw new IndexModelFingerprintError(meta.modelFingerprint, genMeta.model_fingerprint)
  }
}

export interface ExpectedGenerationSpec {
  readonly tokenizer: string
  readonly fieldRecipe?: string
  readonly dims?: number
  readonly modelFingerprint?: string
}

const VEC_INT8_COLUMN_RE = /\bembedding_q\s+INT8\[/i
const VEC_EMBEDDING_DIMS_RE = /\bembedding\s+FLOAT\[(\d+)\]/i

export function extractVecTableDimsFromSql(sql: string): number | null {
  const m = VEC_EMBEDDING_DIMS_RE.exec(sql)
  return m ? Number.parseInt(m[1], 10) : null
}

export function readGenerationEmbedSpec(
  db: BetterSqlite3.Database,
  generation: number,
): { readonly dims: number; readonly modelFingerprint: string } | null {
  const row = db
    .prepare("SELECT dims, model_fingerprint FROM search_generation_meta WHERE generation = ?")
    .get(generation) as { readonly dims: number; readonly model_fingerprint: string } | undefined
  return row ? { dims: row.dims, modelFingerprint: row.model_fingerprint } : null
}

export function readGenerationTokenizer(db: BetterSqlite3.Database, generation: number): string | null {
  if (hasGenerationMetaTokenizerColumn(db)) {
    const row = db
      .prepare("SELECT tokenizer FROM search_generation_meta WHERE generation = ?")
      .get(generation) as { readonly tokenizer: string } | undefined
    return row?.tokenizer ?? null
  }
  const exists = db.prepare("SELECT 1 FROM search_generation_meta WHERE generation = ?").get(generation)
  return exists ? LEGACY_FTS_TOKENIZER.tokenizer : null
}

export function readGenerationFieldRecipe(db: BetterSqlite3.Database, generation: number): string | null {
  if (hasGenerationMetaFieldRecipeColumn(db)) {
    const row = db
      .prepare("SELECT field_recipe FROM search_generation_meta WHERE generation = ?")
      .get(generation) as { readonly field_recipe: string } | undefined
    return row?.field_recipe ?? null
  }
  const exists = db.prepare("SELECT 1 FROM search_generation_meta WHERE generation = ?").get(generation)
  return exists ? LEGACY_FIELD_RECIPE : null
}

function checkVecTableDimsMismatch(
  db: BetterSqlite3.Database,
  generation: number,
  expectedDims: number | undefined,
): IndexRebuildCheck | null {
  if (expectedDims === undefined) return null
  const vecMaster = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(vecTableNameForGeneration(generation)) as { readonly sql: string | null } | undefined
  const actualVecDims = vecMaster?.sql ? extractVecTableDimsFromSql(vecMaster.sql) : null
  if (actualVecDims !== null && actualVecDims !== expectedDims) {
    return { required: true, reason: "dims_mismatch", currentDims: actualVecDims, expectedDims }
  }
  return null
}

function checkVecTableLayoutMismatch(db: BetterSqlite3.Database, generation: number): IndexRebuildCheck | null {
  const vecMaster = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(vecTableNameForGeneration(generation)) as { readonly sql: string | null } | undefined
  return vecMaster?.sql && !VEC_INT8_COLUMN_RE.test(vecMaster.sql) ? { required: true, reason: "vec_layout_mismatch" } : null
}

function checkEmbedSpecNeedsRebuild(
  db: BetterSqlite3.Database,
  generation: number,
  expected: { readonly dims?: number; readonly modelFingerprint?: string },
): IndexRebuildCheck | null {
  const vecMismatch = checkVecTableDimsMismatch(db, generation, expected.dims)
  if (vecMismatch) return vecMismatch
  const spec = readGenerationEmbedSpec(db, generation)
  if (!spec) return checkVecTableLayoutMismatch(db, generation)
  const expectedDims = expected.dims
  if (expectedDims !== undefined && spec.dims !== expectedDims) {
    return { required: true, reason: "dims_mismatch", currentDims: spec.dims, expectedDims }
  }
  const expectedFp = expected.modelFingerprint
  if (expectedFp !== undefined && spec.modelFingerprint !== expectedFp) {
    return {
      required: true,
      reason: "model_fingerprint_mismatch",
      currentModelFingerprint: spec.modelFingerprint,
      expectedModelFingerprint: expectedFp,
    }
  }
  return checkVecTableLayoutMismatch(db, generation)
}

function checkFieldRecipeMismatch(params: {
  readonly db: BetterSqlite3.Database
  readonly generation: number
  readonly ftsTables: readonly { readonly table_name: string }[]
  readonly recordedTokenizer: string | null
  readonly expectedTokenizer: string
  readonly expectedFieldRecipe: string
}): IndexRebuildCheck | null {
  const { db, generation, ftsTables, recordedTokenizer, expectedTokenizer, expectedFieldRecipe } = params
  if (expectedFieldRecipe !== LEGACY_FIELD_RECIPE) {
    for (const entry of ftsTables) {
      if (!hasFtsDocMetadataColumn(db, entry.table_name)) {
        return {
          required: true,
          reason: "field_recipe_mismatch",
          currentTokenizer: recordedTokenizer,
          expectedTokenizer,
          currentFieldRecipe: LEGACY_FIELD_RECIPE,
          expectedFieldRecipe,
        }
      }
    }
  }
  const recordedRecipe = readGenerationFieldRecipe(db, generation)
  if (recordedRecipe !== null && recordedRecipe !== expectedFieldRecipe) {
    return {
      required: true,
      reason: "field_recipe_mismatch",
      currentTokenizer: recordedTokenizer,
      expectedTokenizer,
      currentFieldRecipe: recordedRecipe,
      expectedFieldRecipe,
    }
  }
  return null
}

// Check order: dims_mismatch -> model_fingerprint_mismatch -> vec_layout_mismatch -> tokenizer_mismatch -> field_recipe_mismatch.
// Vector storage dims/model mismatches run first because dims govern vec0 DDL and active-gen adoption;
// FTS checks follow with tokenizer before field_recipe.
export function checkGenerationNeedsRebuild(
  db: BetterSqlite3.Database,
  generation: number,
  expected: string | ExpectedGenerationSpec,
  expectedFieldRecipeArg?: string,
): IndexRebuildCheck {
  const expectedTokenizer = typeof expected === "string" ? expected : expected.tokenizer
  const expectedFieldRecipe = typeof expected === "string" ? expectedFieldRecipeArg : expected.fieldRecipe
  if (typeof expected !== "string") {
    const embedMismatch = checkEmbedSpecNeedsRebuild(db, generation, expected)
    if (embedMismatch) return embedMismatch
  }
  const ftsTables = db
    .prepare("SELECT table_name FROM search_fts_registry WHERE generation = ?")
    .all(generation) as { readonly table_name: string }[]
  for (const entry of ftsTables) {
    const master = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(entry.table_name) as { readonly sql: string | null } | undefined
    const actual = master?.sql ? extractFts5TokenizerFromSql(master.sql) : null
    if (actual !== null && actual !== expectedTokenizer) {
      return {
        required: true,
        reason: "tokenizer_mismatch",
        currentTokenizer: actual,
        expectedTokenizer,
      }
    }
  }
  const recorded = readGenerationTokenizer(db, generation)
  if (recorded !== null && recorded !== expectedTokenizer) {
    return {
      required: true,
      reason: "tokenizer_mismatch",
      currentTokenizer: recorded,
      expectedTokenizer,
    }
  }
  if (expectedFieldRecipe !== undefined) {
    const recipeMismatch = checkFieldRecipeMismatch({
      db,
      generation,
      ftsTables,
      recordedTokenizer: recorded,
      expectedTokenizer,
      expectedFieldRecipe,
    })
    if (recipeMismatch) return recipeMismatch
  }
  return { required: false, currentTokenizer: recorded, expectedTokenizer }
}

export function ensureIndexGenerationTables(
  db: BetterSqlite3.Database,
  meta: {
    readonly corpusId: string
    readonly generation: number
    readonly namespace: string
    readonly dims: number
    readonly modelFingerprint: string
    readonly tokenizer: string
    readonly fieldRecipe?: string
    readonly vecTable: string
  },
): void {
  ensureGenerationMetaTokenizerColumn(db)
  ensureGenerationMetaFieldRecipeColumn(db)
  ensureSearchDocMetadataColumn(db)
  ensureSearchDocVersionIndex(db)
  ensurePageSpanBaseSchema(db)
  const hasOwner = Boolean(db.prepare("SELECT 1 FROM search_meta WHERE singleton = 1").get())
  const hasGen = Boolean(db.prepare("SELECT 1 FROM search_generation_meta WHERE generation = ?").get(meta.generation))
  const hasVec = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(meta.vecTable))
  if (hasOwner && hasGen && hasVec) return
  const nowIso = new Date().toISOString()
  if (!hasOwner) {
    db.prepare("INSERT OR IGNORE INTO search_meta (singleton, corpus_id, created_at) VALUES (1, ?, ?)").run(meta.corpusId, nowIso)
  }
  if (!hasGen) {
    db.prepare(
      `INSERT OR IGNORE INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, field_recipe, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(meta.generation, meta.namespace, meta.corpusId, meta.dims, meta.modelFingerprint, meta.tokenizer, meta.fieldRecipe ?? SHIPPED_FIELD_RECIPE, nowIso)
  }
  if (!hasVec) ensureVecTable(db, meta.generation, meta.dims)
}
