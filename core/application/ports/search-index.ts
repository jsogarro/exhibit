import type { Id } from "../../domain/ids"

export type MatchedField = "title" | "caption" | "cells" | "series" | "pageContext" | "vector"

export interface IndexDoc {
  readonly docId: Id<"itv">
  readonly workspaceId: Id<"ws">
  readonly corpusId: string
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly itemId: Id<"itm">
  readonly kind: "chart" | "table"
  readonly seriesId?: Id<"pser">
  readonly editionPeriod?: string
  readonly publisherId?: Id<"pub">
  readonly title: string
  readonly caption?: string
  readonly seriesNames?: string
  readonly axisLabels?: string
  readonly headers?: string
  readonly cells?: string
  readonly summary?: string
  readonly pageContext?: string
  readonly docMetadata?: string
  readonly text: string
  readonly vector?: Float32Array
  readonly imageVector?: Float32Array
}

export interface IndexFilter {
  readonly workspaceId: Id<"ws">
  readonly kinds?: readonly ("chart" | "table")[]
  readonly documentIds?: readonly Id<"doc">[]
  readonly seriesIds?: readonly Id<"pser">[]
  readonly publisherIds?: readonly Id<"pub">[]
  readonly editionPeriod?: { readonly from?: string; readonly to?: string; readonly includeUndated?: boolean }
}

export interface Candidate {
  readonly docId: Id<"itv">
  readonly rank: number
  readonly score: number
  readonly arm: "text" | "vector" | "image"
  readonly matchedFields?: readonly MatchedField[]
}

export interface SearchIndexInfo {
  readonly engine: string
  readonly namespace: string
  readonly corpusId: string
  readonly generation: number
  readonly dims: number
  readonly modelFingerprint: string
  readonly tokenizer?: string
  readonly fieldRecipe?: string
  readonly capabilities: {
    readonly text: boolean
    readonly vector: boolean
    readonly image: boolean
    readonly nativeHybrid: boolean
  }
}

export type IndexRebuildReason =
  | "dims_mismatch"
  | "model_fingerprint_mismatch"
  | "tokenizer_mismatch"
  | "field_recipe_mismatch"
  | "vec_layout_mismatch"

export interface IndexRebuildCheck {
  readonly required: boolean
  readonly reason?: IndexRebuildReason
  readonly currentTokenizer?: string | null
  readonly expectedTokenizer?: string
  readonly currentFieldRecipe?: string | null
  readonly expectedFieldRecipe?: string
  readonly currentDims?: number | null
  readonly expectedDims?: number
  readonly currentModelFingerprint?: string | null
  readonly expectedModelFingerprint?: string
}

export class IndexOwnershipError extends Error {
  readonly code = "index_ownership_mismatch"
  constructor(expectedCorpusId: string, actualCorpusId: string) {
    super(`Index ownership mismatch: expected corpus "${expectedCorpusId}", found "${actualCorpusId}"`)
    this.name = "IndexOwnershipError"
  }
}

export class IndexDimensionError extends Error {
  readonly code = "index_dimension_mismatch"
  constructor(expectedDims: number, actualDims: number) {
    super(`Index dimension mismatch: expected ${String(expectedDims)}, got ${String(actualDims)}`)
    this.name = "IndexDimensionError"
  }
}

export class IndexModelFingerprintError extends Error {
  readonly code = "index_model_fingerprint_mismatch"
  constructor(expectedFp: string, actualFp: string) {
    super(`Index model fingerprint mismatch: expected "${expectedFp}", found "${actualFp}"`)
    this.name = "IndexModelFingerprintError"
  }
}

export interface SearchIndex {
  readonly info: SearchIndexInfo
  ensure(): Promise<void>
  upsert(docs: readonly IndexDoc[]): Promise<{ readonly written: number }>
  setVectors(
    items: readonly {
      readonly docId: Id<"itv">
      readonly workspaceId: Id<"ws">
      readonly kind?: "chart" | "table"
      readonly vector: Float32Array
      readonly imageVector?: Float32Array
    }[],
  ): Promise<void>
  deleteDocs(docIds: readonly Id<"itv">[]): Promise<{ readonly deleted: number }>
  queryText(q: {
    readonly text: string
    readonly operator?: "AND" | "OR"
    readonly filter: IndexFilter
    readonly limit: number
    readonly cursor?: string
  }): Promise<{
    readonly candidates: readonly Candidate[]
    readonly nextCursor: string | null
    readonly totalExact?: number
  }>
  queryVector(q: {
    readonly vector: Float32Array
    readonly arm: "vector" | "image"
    readonly filter: IndexFilter
    readonly limit: number
    readonly cursor?: string
  }): Promise<{
    readonly candidates: readonly Candidate[]
    readonly nextCursor: string | null
  }>
  listDocIds(
    cursor?: string,
    limit?: number,
  ): Promise<{ readonly ids: readonly Id<"itv">[]; readonly nextCursor: string | null }>
  stats(): Promise<{ readonly docs: number; readonly vectors: number; readonly bytes: number | null }>
  needsRebuild?(): Promise<IndexRebuildCheck>
  drop(confirm: { readonly namespace: string }): Promise<void>
  close?(): Promise<void> | void
}
