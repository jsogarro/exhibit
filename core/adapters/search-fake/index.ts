import {
  IndexDimensionError,
  IndexModelFingerprintError,
  IndexOwnershipError,
  type IndexDoc,
  type PageSpanDoc,
  type PageSpanVersionEntry,
  type SearchIndex,
} from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { SHIPPED_FIELD_RECIPE } from "../../domain/search/field-recipe"
import { SHIPPED_FTS_TOKENIZER } from "../../domain/search/tokenizer"
import { runFakePageSpanQuery, runFakeTextQuery, runFakeVectorQuery } from "./match"

export interface FakeNamespaceBucket {
  readonly corpusId: string
  readonly dims: number
  readonly modelFingerprint: string
  readonly tokenizer: string
  readonly fieldRecipe: string
  readonly docs: Map<Id<"itv">, IndexDoc>
  readonly pageSpans: Map<string, PageSpanDoc>
}

export interface FakeSearchBackendState {
  readonly namespaces: Map<string, FakeNamespaceBucket>
}

export function createFakeSearchBackend(): FakeSearchBackendState {
  return { namespaces: new Map() }
}

export interface CreateFakeSearchIndexOptions {
  readonly corpusId: string
  readonly generation: number
  readonly dims: number
  readonly modelFingerprint: string
  readonly expectedDims?: number
  readonly expectedModelFingerprint?: string
  readonly tokenizer?: string
  readonly fieldRecipe?: string
  readonly sharedState?: FakeSearchBackendState
  readonly namespaceOverride?: string
}

export interface FakeSearchIndex extends SearchIndex {
  readonly sharedState: FakeSearchBackendState
}

function assertBucketMeta(bucket: FakeNamespaceBucket, options: CreateFakeSearchIndexOptions): void {
  if (bucket.corpusId !== options.corpusId) throw new IndexOwnershipError(options.corpusId, bucket.corpusId)
  if (bucket.dims !== options.dims) throw new IndexDimensionError(options.dims, bucket.dims)
  if (bucket.modelFingerprint !== options.modelFingerprint) {
    throw new IndexModelFingerprintError(options.modelFingerprint, bucket.modelFingerprint)
  }
}

function upsertIntoBucket(bucket: FakeNamespaceBucket, docs: readonly IndexDoc[], dims: number): number {
  for (const doc of docs) {
    if (doc.vector && doc.vector.length !== dims) throw new IndexDimensionError(dims, doc.vector.length)
    if (doc.imageVector && doc.imageVector.length !== dims) throw new IndexDimensionError(dims, doc.imageVector.length)
  }
  for (const doc of docs) {
    const prev = bucket.docs.get(doc.docId)
    bucket.docs.set(doc.docId, {
      ...doc,
      vector: doc.vector ?? prev?.vector,
      imageVector: doc.imageVector ?? prev?.imageVector,
    })
  }
  return docs.length
}

function setVectorsInBucket(
  bucket: FakeNamespaceBucket,
  items: readonly { readonly docId: Id<"itv">; readonly vector: Float32Array; readonly imageVector?: Float32Array }[],
  dims: number,
): void {
  for (const item of items) {
    if (item.vector.length !== dims) throw new IndexDimensionError(dims, item.vector.length)
  }
  for (const item of items) {
    const prev = bucket.docs.get(item.docId)
    if (prev) {
      bucket.docs.set(item.docId, {
        ...prev,
        vector: new Float32Array(item.vector),
        imageVector: item.imageVector ? new Float32Array(item.imageVector) : prev.imageVector,
      })
    }
  }
}

function ensureBucket(
  sharedState: FakeSearchBackendState,
  namespace: string,
  options: CreateFakeSearchIndexOptions,
): void {
  const existing = sharedState.namespaces.get(namespace)
  if (existing) {
    assertBucketMeta(existing, options)
    return
  }
  sharedState.namespaces.set(namespace, {
    corpusId: options.corpusId,
    dims: options.dims,
    modelFingerprint: options.modelFingerprint,
    tokenizer: options.tokenizer ?? SHIPPED_FTS_TOKENIZER.tokenizer,
    fieldRecipe: options.fieldRecipe ?? SHIPPED_FIELD_RECIPE,
    docs: new Map(),
    pageSpans: new Map(),
  })
}

function listBucketDocIds(bucket: FakeNamespaceBucket, cursor?: string, limit = 100) {
  const allIds = Array.from(bucket.docs.keys()).toSorted((a, b) => a.localeCompare(b))
  const filtered = cursor ? allIds.filter((id) => id > cursor) : allIds
  const slice = filtered.slice(0, limit)
  return { ids: slice, nextCursor: filtered.length > limit && slice.length > 0 ? slice[slice.length - 1] : null }
}

function countBucketStats(bucket: FakeNamespaceBucket): { readonly docs: number; readonly vectors: number; readonly bytes: null } {
  let vectors = 0
  for (const doc of bucket.docs.values()) if (doc.vector) vectors += 1
  return { docs: bucket.docs.size, vectors, bytes: null }
}

function listBucketPageSpanVersions(
  bucket: FakeNamespaceBucket,
  workspaceId: Id<"ws">,
): readonly PageSpanVersionEntry[] {
  const counts = new Map<string, PageSpanVersionEntry>()
  for (const span of bucket.pageSpans.values()) {
    if (span.workspaceId !== workspaceId) continue
    const key = `${span.documentVersionId}|${String(span.pageNo)}|${span.textSha256}`
    const prev = counts.get(key)
    counts.set(key, {
      documentVersionId: span.documentVersionId,
      pageNo: span.pageNo,
      textSha256: span.textSha256,
      spanCount: (prev?.spanCount ?? 0) + 1,
    })
  }
  return Array.from(counts.values()).toSorted(
    (a, b) => a.documentVersionId.localeCompare(b.documentVersionId) || a.pageNo - b.pageNo,
  )
}

export function createFakeSearchIndex(options: CreateFakeSearchIndexOptions): FakeSearchIndex {
  const sharedState = options.sharedState ?? createFakeSearchBackend()
  const namespace = options.namespaceOverride ?? `cs-${options.corpusId}-g${String(options.generation)}`
  const tokenizer = options.tokenizer ?? SHIPPED_FTS_TOKENIZER.tokenizer
  const fieldRecipe = options.fieldRecipe ?? SHIPPED_FIELD_RECIPE
  const requireBucket = (): FakeNamespaceBucket => {
    const existing = sharedState.namespaces.get(namespace)
    if (!existing) throw new Error(`Namespace "${namespace}" not ensured`)
    assertBucketMeta(existing, options)
    return existing
  }
  return {
    sharedState,
    info: {
      engine: "fake", namespace, corpusId: options.corpusId, generation: options.generation,
      dims: options.dims, modelFingerprint: options.modelFingerprint, tokenizer, fieldRecipe,
      capabilities: { text: true, vector: true, image: false, nativeHybrid: false },
    },
    async ensure() { ensureBucket(sharedState, namespace, options); await Promise.resolve() },
    async upsert(docs) { return await Promise.resolve({ written: upsertIntoBucket(requireBucket(), docs, options.dims) }) },
    async setVectors(items) { setVectorsInBucket(requireBucket(), items, options.dims); await Promise.resolve() },
    async deleteDocs(docIds) {
      const bucket = requireBucket()
      let deleted = 0
      for (const id of docIds) if (bucket.docs.delete(id)) deleted += 1
      return await Promise.resolve({ deleted })
    },
    async queryText(q) { return await Promise.resolve(runFakeTextQuery(Array.from(requireBucket().docs.values()), q)) },
    async queryVector(q) {
      const bucket = requireBucket()
      if (q.vector.length !== options.dims) throw new IndexDimensionError(options.dims, q.vector.length)
      return await Promise.resolve(runFakeVectorQuery(Array.from(bucket.docs.values()), q))
    },
    listDocIds: (cursor, limit = 100) => Promise.resolve(listBucketDocIds(requireBucket(), cursor, limit)),
    stats: () => Promise.resolve(countBucketStats(requireBucket())),
    async upsertPageSpans(spans) {
      const bucket = requireBucket()
      for (const span of spans) bucket.pageSpans.set(span.spanId, span)
      return await Promise.resolve({ written: spans.length })
    },
    async deletePageSpansByVersions(workspaceId, documentVersionIds) {
      const bucket = requireBucket()
      const targets = new Set(documentVersionIds)
      let deleted = 0
      for (const [id, span] of bucket.pageSpans) {
        if (span.workspaceId === workspaceId && targets.has(span.documentVersionId)) {
          bucket.pageSpans.delete(id)
          deleted += 1
        }
      }
      return await Promise.resolve({ deleted })
    },
    async queryPageSpans(q) {
      return await Promise.resolve(runFakePageSpanQuery(Array.from(requireBucket().pageSpans.values()), q))
    },
    listPageSpanVersions: (workspaceId) => Promise.resolve(listBucketPageSpanVersions(requireBucket(), workspaceId)),
    needsRebuild: () => {
      const existing = sharedState.namespaces.get(namespace)
      const expectedDims = options.expectedDims ?? options.dims
      const expectedFp = options.expectedModelFingerprint ?? options.modelFingerprint
      if (!existing) {
        return Promise.resolve({ required: false, currentTokenizer: null, expectedTokenizer: tokenizer })
      }
      if (existing.dims !== expectedDims) {
        return Promise.resolve({
          required: true,
          reason: "dims_mismatch" as const,
          currentDims: existing.dims,
          expectedDims,
        })
      }
      if (existing.modelFingerprint !== expectedFp) {
        return Promise.resolve({
          required: true,
          reason: "model_fingerprint_mismatch" as const,
          currentModelFingerprint: existing.modelFingerprint,
          expectedModelFingerprint: expectedFp,
        })
      }
      if (existing.tokenizer !== tokenizer) {
        return Promise.resolve({
          required: true,
          reason: "tokenizer_mismatch" as const,
          currentTokenizer: existing.tokenizer,
          expectedTokenizer: tokenizer,
        })
      }
      if (existing.fieldRecipe !== fieldRecipe) {
        return Promise.resolve({
          required: true,
          reason: "field_recipe_mismatch" as const,
          currentTokenizer: existing.tokenizer,
          expectedTokenizer: tokenizer,
          currentFieldRecipe: existing.fieldRecipe,
          expectedFieldRecipe: fieldRecipe,
        })
      }
      return Promise.resolve({ required: false, currentTokenizer: existing.tokenizer, expectedTokenizer: tokenizer })
    },
    async drop(confirm) {
      requireBucket()
      if (confirm.namespace !== namespace) throw new Error(`Namespace mismatch on drop: expected "${namespace}", got "${confirm.namespace}"`)
      sharedState.namespaces.delete(namespace)
      await Promise.resolve()
    },
    close: () => Promise.resolve(),
  }
}
