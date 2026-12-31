import type { PrivacyLevel } from "../../domain/ai/privacy"
import type { Clock } from "../../domain/clock"
import type { Hasher, Id } from "../../domain/ids"
import { buildDocumentMetadataText } from "../../domain/search/document-metadata"
import { augmentDocPercentFields } from "../../domain/search/percent-tokens"
import { prepareEmbedTextRoute } from "../ai/embed-text"
import type { LocalUserPrincipal } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { EmbedCache } from "../ports/embed-cache"
import type { Gateway, UsageMeter } from "../ports/gateway"
import type { LeaseStore } from "../ports/lease"
import type { IndexDoc, SearchIndex } from "../ports/search-index"
import { hydrateBatchPageContext } from "./page-context"
import type { IndexableItemRow, IndexCatalogStore, IndexGenerationFactory } from "./types"

export interface CreateIndexServiceDeps {
  readonly store: IndexCatalogStore
  readonly indexFactory: IndexGenerationFactory
  readonly embedCache: EmbedCache
  readonly gateway: Gateway
  readonly usageMeter: UsageMeter
  readonly leases: LeaseStore
  readonly blobs?: BlobStore
  readonly aliases?: Readonly<Record<string, string>>
  readonly clock: Clock
  readonly hasher: Hasher
  readonly batchSize: number
  readonly vectorStoreEnabled: boolean
  readonly indexImagesEnabled: boolean
  readonly privacyLevel: PrivacyLevel
  readonly getLocalPrincipal: () => Promise<LocalUserPrincipal>
}

export const DEFAULT_INDEX_NAME = "default"
export const INDEX_LEASE_TTL_MS = 60_000

export function toIndexDoc(
  corpusId: string,
  row: IndexableItemRow,
  aliases?: Readonly<Record<string, string>>,
): IndexDoc {
  const docMetadata = buildDocumentMetadataText(
    {
      documentTitle: row.documentTitle,
      publisherName: row.publisherName,
      seriesName: row.seriesName,
      editionLabel: row.editionLabel,
      editionPeriod: row.editionPeriod,
      locator: row.documentLocator,
    },
    aliases,
  )
  return augmentDocPercentFields({
    docId: row.itemVersionId, workspaceId: row.workspaceId, corpusId,
    documentId: row.documentId, documentVersionId: row.documentVersionId, itemId: row.itemId,
    kind: row.kind, seriesId: row.seriesId, publisherId: row.publisherId, editionPeriod: row.editionPeriod,
    title: row.title, caption: row.caption, seriesNames: row.seriesNames, axisLabels: row.axisLabels,
    headers: row.headers, cells: row.cells, summary: row.summary, pageContext: row.pageContext,
    docMetadata, text: row.searchText,
  })
}

function parseEmbeddingsResponse(raw: unknown, expectedCount: number, expectedDims: number): Float32Array[] {
  if (!raw || typeof raw !== "object" || !("embeddings" in raw)) throw new Error("Invalid embeddings payload")
  const embeddings = (raw as { readonly embeddings?: unknown }).embeddings
  if (!Array.isArray(embeddings) || embeddings.length !== expectedCount) {
    throw new Error(`Expected ${String(expectedCount)} embeddings`)
  }
  return embeddings.map((vec) => {
    if (!Array.isArray(vec) || vec.length !== expectedDims) {
      throw new Error(`Expected embedding length ${String(expectedDims)}`)
    }
    return new Float32Array(vec.map((n) => Number(n)))
  })
}

function buildEmbedText(row: IndexableItemRow): string {
  return [row.title, row.caption, row.seriesNames, row.axisLabels, row.headers, row.searchText]
    .filter((s) => s.trim().length > 0)
    .join(" ")
}

async function lookupCachedEmbeddings(params: {
  readonly deps: CreateIndexServiceDeps
  readonly workspaceId: Id<"ws">
  readonly documentVersionId: Id<"dv">
  readonly entries: readonly { readonly row: IndexableItemRow; readonly text: string }[]
  readonly model: string
  readonly dims: number
}): Promise<{
  readonly results: Map<Id<"itv">, Float32Array>
  readonly misses: readonly { readonly row: IndexableItemRow; readonly text: string; readonly inputSha256: string }[]
  readonly cacheHits: number
}> {
  const results = new Map<Id<"itv">, Float32Array>()
  const misses: { readonly row: IndexableItemRow; readonly text: string; readonly inputSha256: string }[] = []
  let cacheHits = 0
  for (const { row, text } of params.entries) {
    const inputSha256 = params.deps.hasher.sha256(text)
    const cached = await params.deps.embedCache.get({ workspaceId: params.workspaceId, model: params.model, dims: params.dims, inputSha256 })
    if (cached?.length === params.dims) {
      await params.deps.embedCache.recordOwner({ workspaceId: params.workspaceId, documentVersionId: params.documentVersionId, model: params.model, dims: params.dims, inputSha256 })
      results.set(row.itemVersionId, cached)
      cacheHits += 1
    } else {
      misses.push({ row, text, inputSha256 })
    }
  }
  return { results, misses, cacheHits }
}

export async function embedBatchTexts(params: {
  readonly deps: CreateIndexServiceDeps
  readonly scope: WorkspaceScope
  readonly documentVersionId: Id<"dv">
  readonly rows: readonly IndexableItemRow[]
  readonly dims: number
  readonly signal?: AbortSignal
}): Promise<{
  readonly vectors: readonly { readonly row: IndexableItemRow; readonly vector: Float32Array }[]
  readonly cacheHits: number
}> {
  const { deps, scope, documentVersionId, rows, dims, signal } = params
  if (rows.length === 0) return { vectors: [], cacheHits: 0 }
  const { decision, routeReq, texts } = prepareEmbedTextRoute({
    gateway: deps.gateway,
    workspaceId: scope.workspaceId,
    privacy: deps.privacyLevel,
    maxCostUsd: 1,
    texts: rows.map(buildEmbedText),
  })
  const entries = rows.map((row, i) => ({ row, text: texts[i] }))
  const { results, misses, cacheHits } = await lookupCachedEmbeddings({
    deps, workspaceId: scope.workspaceId, documentVersionId, entries, model: decision.model, dims,
  })

  if (misses.length > 0) {
    const principal = await deps.getLocalPrincipal()
    const reserved = await deps.usageMeter.reserve(principal, null, "embed.text", Math.max(100, Math.round(decision.costCeilingUsd * 1_000_000)))
    if (!reserved.ok) throw new Error(`Budget denied for embed.text (${reserved.reason})`)
    const callRes = await deps.gateway.call<readonly Float32Array[]>(
      routeReq,
      { kind: "embeddings", input: misses.map((m) => m.text), ...(decision.params.dimensions === undefined ? {} : { dimensions: dims }) },
      (raw) => parseEmbeddingsResponse(raw, misses.length, dims),
      { signal: signal ?? new AbortController().signal, reservation: reserved.reservation, source: "job", requestId: scope.requestId },
    )
    for (let i = 0; i < misses.length; i += 1) {
      const miss = misses[i]
      const vec = callRes.value[i]
      await deps.embedCache.putWithOwner({ workspaceId: scope.workspaceId, documentVersionId, model: decision.model, dims, inputSha256: miss.inputSha256, vector: vec })
      results.set(miss.row.itemVersionId, vec)
    }
  }

  return {
    vectors: rows.map((row) => {
      const vector = results.get(row.itemVersionId)
      if (!vector) throw new Error(`Missing embedding vector for ${row.itemVersionId}`)
      return { row, vector }
    }),
    cacheHits,
  }
}

export async function runImageEmbedForVersion(
  deps: CreateIndexServiceDeps,
  params: { readonly scope: WorkspaceScope; readonly documentVersionId: Id<"dv">; readonly generation: number },
): Promise<{ readonly imageState: "ready" | "failed" }> {
  const { scope, documentVersionId, generation } = params
  try {
    const principal = await deps.getLocalPrincipal()
    const decision = deps.gateway.route({
      workspaceId: scope.workspaceId, task: "embed.image", inputs: { imageCount: 1 },
      constraints: { privacy: deps.privacyLevel, maxCostUsd: 1 }, jobId: null,
    })
    const reserved = await deps.usageMeter.reserve(principal, null, "embed.image", Math.max(100, Math.round(decision.costCeilingUsd * 1_000_000)))
    if (!reserved.ok) throw new Error("Budget denied for embed.image")
    await deps.gateway.call(
      { workspaceId: scope.workspaceId, task: "embed.image", inputs: { imageCount: 1 }, constraints: { privacy: deps.privacyLevel, maxCostUsd: 1 }, jobId: null },
      { kind: "embeddings", input: [documentVersionId] },
      (raw) => raw,
      { signal: new AbortController().signal, reservation: reserved.reservation, source: "job", requestId: scope.requestId },
    )
    await deps.store.upsertIndexState({
      workspaceId: scope.workspaceId, documentVersionId, indexName: DEFAULT_INDEX_NAME, generation,
      imageState: "ready", updatedAt: deps.clock.now().toISOString(),
    })
    return { imageState: "ready" }
  } catch (err) {
    await deps.store.upsertIndexState({
      workspaceId: scope.workspaceId, documentVersionId, indexName: DEFAULT_INDEX_NAME, generation,
      imageState: "failed", lastError: err instanceof Error ? err.message.slice(0, 500) : "image indexing failed",
      updatedAt: deps.clock.now().toISOString(),
    })
    return { imageState: "failed" }
  }
}

export async function upsertBatchedItems(params: {
  readonly index: SearchIndex
  readonly corpusId: string
  readonly scope: WorkspaceScope
  readonly blobs?: BlobStore
  readonly aliases?: Readonly<Record<string, string>>
  readonly batchSize: number
  readonly fetchBatch: (afterId: Id<"itv"> | null) => Promise<readonly IndexableItemRow[]>
  readonly signal?: AbortSignal
  readonly onAfterBatch?: (batchNo: number) => Promise<void> | void
}): Promise<{ readonly indexed: number; readonly canceled: boolean }> {
  let afterId: Id<"itv"> | null = null
  let indexed = 0
  let batchCount = 0
  const pageTextCache = new Map<string, string | null>()
  for (;;) {
    if (params.signal?.aborted) return { indexed, canceled: true }
    const batch = await params.fetchBatch(afterId)
    if (batch.length === 0) break
    const hydrated = await hydrateBatchPageContext({
      rows: batch,
      scope: params.scope,
      blobs: params.blobs,
      pageTextCache,
    })
    await params.index.upsert(hydrated.map((row) => toIndexDoc(params.corpusId, row, params.aliases)))
    indexed += batch.length
    batchCount += 1
    afterId = batch[batch.length - 1].itemVersionId
    await params.onAfterBatch?.(batchCount)
    if (batch.length < params.batchSize) break
  }
  return { indexed, canceled: false }
}

export async function runReconcilePass(
  deps: CreateIndexServiceDeps,
  scope: WorkspaceScope,
  batchSize: number,
): Promise<{ readonly added: number; readonly deleted: number }> {
  const idx = deps.indexFactory.getActiveIndex()
  await idx.ensure()
  const corpusId = await deps.store.getCorpusId()
  const liveIds = new Set(await deps.store.listLiveItemIds(scope.workspaceId))
  const indexedIds = new Set<Id<"itv">>()
  let cursor: string | undefined
  for (;;) {
    const page = await idx.listDocIds(cursor, 250)
    for (const id of page.ids) indexedIds.add(id)
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  const orphans = Array.from(indexedIds).filter((id) => !liveIds.has(id))
  const missing = Array.from(liveIds).filter((id) => !indexedIds.has(id))
  let deleted = 0
  for (let i = 0; i < orphans.length; i += batchSize) {
    deleted += (await idx.deleteDocs(orphans.slice(i, i + batchSize))).deleted
  }
  let added = 0
  const pageTextCache = new Map<string, string | null>()
  for (let i = 0; i < missing.length; i += batchSize) {
    const rows = await deps.store.getItemsByIds(scope.workspaceId, missing.slice(i, i + batchSize))
    if (rows.length > 0) {
      const hydrated = await hydrateBatchPageContext({ rows, scope, blobs: deps.blobs, pageTextCache })
      added += (await idx.upsert(hydrated.map((r) => toIndexDoc(corpusId, r, deps.aliases)))).written
    }
  }
  await deps.store.reconcileCorpusStats(scope.workspaceId, deps.clock.now().toISOString())
  return { added, deleted }
}
