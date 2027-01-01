import type { Id } from "../../domain/ids"
import type { WorkspaceScope } from "../ports/catalog"
import type { SearchIndex } from "../ports/search-index"
import {
  DEFAULT_INDEX_NAME,
  embedBatchTexts,
  INDEX_LEASE_TTL_MS,
  runImageEmbedForVersion,
  runReconcilePass,
  toIndexDoc,
  upsertBatchedItems,
  type CreateIndexServiceDeps,
} from "./embed-batch"
import { backfillOrRebuildPageText, indexVersionPageText } from "./page-text"
import type { IndexBatchOptions, IndexService, RebuildGenerationOptions } from "./types"

export { toIndexDoc, type CreateIndexServiceDeps }

function resolveInitialVectorState(
  vectorPending: boolean | undefined,
  vectorStoreEnabled: boolean,
  indexed: number,
): "ready" | "pending" | "disabled" | undefined {
  if (vectorPending === false) return undefined
  if (!vectorStoreEnabled) return "disabled"
  return indexed === 0 ? "ready" : "pending"
}

async function runVectorBatchLoop(params: {
  readonly deps: CreateIndexServiceDeps
  readonly scope: WorkspaceScope
  readonly documentVersionId: Id<"dv">
  readonly idx: SearchIndex
  readonly batchSize: number
  readonly options: IndexBatchOptions
}): Promise<{ readonly embedded: number; readonly cacheHits: number; readonly canceled: boolean; readonly embeddedIds: ReadonlySet<Id<"itv">> }> {
  let afterId: Id<"itv"> | null = null
  let embedded = 0
  let cacheHits = 0
  let batchCount = 0
  const embeddedIds = new Set<Id<"itv">>()
  for (;;) {
    if (params.options.signal?.aborted) return { embedded, cacheHits, canceled: true, embeddedIds }
    const batch = await params.deps.store.listVersionItemsBatch({
      workspaceId: params.scope.workspaceId,
      documentVersionId: params.documentVersionId,
      afterId,
      limit: params.batchSize,
    })
    if (batch.length === 0) break
    const res = await embedBatchTexts({
      deps: params.deps, scope: params.scope, documentVersionId: params.documentVersionId,
      rows: batch, dims: params.idx.info.dims, signal: params.options.signal,
    })
    await params.idx.setVectors(res.vectors.map(({ row, vector }) => ({ docId: row.itemVersionId, workspaceId: row.workspaceId, kind: row.kind, vector })))
    for (const row of batch) embeddedIds.add(row.itemVersionId)
    embedded += batch.length
    cacheHits += res.cacheHits
    batchCount += 1
    afterId = batch[batch.length - 1].itemVersionId
    await params.options.onAfterBatch?.(batchCount)
    if (batch.length < params.batchSize) break
  }
  return { embedded, cacheHits, canceled: false, embeddedIds }
}

async function hasUnembeddedActiveItems(params: {
  readonly deps: CreateIndexServiceDeps
  readonly scope: WorkspaceScope
  readonly documentVersionId: Id<"dv">
  readonly batchSize: number
  readonly embeddedIds: ReadonlySet<Id<"itv">>
}): Promise<boolean> {
  let afterId: Id<"itv"> | null = null
  for (;;) {
    const batch = await params.deps.store.listVersionItemsBatch({
      workspaceId: params.scope.workspaceId,
      documentVersionId: params.documentVersionId,
      afterId,
      limit: params.batchSize,
    })
    if (batch.length === 0) return false
    for (const row of batch) {
      if (!params.embeddedIds.has(row.itemVersionId)) return true
    }
    afterId = batch[batch.length - 1].itemVersionId
    if (batch.length < params.batchSize) return false
  }
}

async function executeKeywordIndex(
  deps: CreateIndexServiceDeps,
  batchSize: number,
  params: { readonly scope: WorkspaceScope; readonly documentVersionId: Id<"dv">; readonly options: IndexBatchOptions & { readonly targetIndex?: SearchIndex; readonly vectorPending?: boolean } },
): Promise<{ readonly indexed: number; readonly canceled: boolean }> {
  const idx = params.options.targetIndex ?? deps.indexFactory.getActiveIndex()
  await idx.ensure()
  const corpusId = await deps.store.getCorpusId()
  const res = await upsertBatchedItems({
    index: idx, corpusId, scope: params.scope, blobs: deps.blobs, aliases: deps.aliases, batchSize,
    signal: params.options.signal, onAfterBatch: params.options.onAfterBatch,
    fetchBatch: (afterId) => deps.store.listVersionItemsBatch({ workspaceId: params.scope.workspaceId, documentVersionId: params.documentVersionId, afterId, limit: batchSize }),
  })
  if (res.canceled) return res
  const supersededIds = (await deps.store.listSupersededVersionItemIds?.(params.scope.workspaceId, params.documentVersionId)) ?? []
  if (supersededIds.length > 0) await idx.deleteDocs(supersededIds)
  await indexVersionPageText({
    index: idx,
    store: deps.store,
    blobs: deps.blobs,
    hasher: deps.hasher,
    corpusId,
    scope: params.scope,
    documentVersionId: params.documentVersionId,
  })
  const vectorState = resolveInitialVectorState(params.options.vectorPending, deps.vectorStoreEnabled, res.indexed)
  await deps.store.upsertIndexState({
    workspaceId: params.scope.workspaceId, documentVersionId: params.documentVersionId,
    indexName: DEFAULT_INDEX_NAME, generation: idx.info.generation, keywordState: "ready",
    ...(vectorState ? { vectorState } : {}),
    imageState: "disabled", indexedDocs: res.indexed, lastError: null, updatedAt: deps.clock.now().toISOString(),
  })
  return res
}

async function executeVectorIndex(
  deps: CreateIndexServiceDeps,
  batchSize: number,
  params: { readonly scope: WorkspaceScope; readonly documentVersionId: Id<"dv">; readonly options: IndexBatchOptions & { readonly targetIndex?: SearchIndex } },
): Promise<{ readonly embedded: number; readonly cacheHits: number; readonly vectorState: "ready" | "failed" | "disabled"; readonly canceled: boolean }> {
  const idx = params.options.targetIndex ?? deps.indexFactory.getActiveIndex()
  if (!deps.vectorStoreEnabled) {
    await deps.store.upsertIndexState({ workspaceId: params.scope.workspaceId, documentVersionId: params.documentVersionId, indexName: DEFAULT_INDEX_NAME, generation: idx.info.generation, vectorState: "disabled", updatedAt: deps.clock.now().toISOString() })
    return { embedded: 0, cacheHits: 0, vectorState: "disabled", canceled: false }
  }
  await idx.ensure()
  try {
    const res = await runVectorBatchLoop({ deps, scope: params.scope, documentVersionId: params.documentVersionId, idx, batchSize, options: params.options })
    if (res.canceled) return { embedded: res.embedded, cacheHits: res.cacheHits, canceled: true, vectorState: "failed" }
    const staleAgainstCurrentItems = await hasUnembeddedActiveItems({
      deps,
      scope: params.scope,
      documentVersionId: params.documentVersionId,
      batchSize,
      embeddedIds: res.embeddedIds,
    })
    if (staleAgainstCurrentItems) {
      return { embedded: res.embedded, cacheHits: res.cacheHits, canceled: false, vectorState: "ready" }
    }
    await deps.store.upsertIndexState({ workspaceId: params.scope.workspaceId, documentVersionId: params.documentVersionId, indexName: DEFAULT_INDEX_NAME, generation: idx.info.generation, vectorState: "ready", lastError: null, updatedAt: deps.clock.now().toISOString() })
    return { embedded: res.embedded, cacheHits: res.cacheHits, canceled: false, vectorState: "ready" }
  } catch (err) {
    await deps.store.upsertIndexState({
      workspaceId: params.scope.workspaceId, documentVersionId: params.documentVersionId,
      indexName: DEFAULT_INDEX_NAME, generation: idx.info.generation, vectorState: "failed",
      lastError: err instanceof Error ? err.message.slice(0, 500) : "vector indexing failed",
      updatedAt: deps.clock.now().toISOString(),
    })
    return { embedded: 0, cacheHits: 0, vectorState: "failed", canceled: false }
  }
}

async function prepareNextGeneration(deps: CreateIndexServiceDeps, scope: WorkspaceScope) {
  const activeIndex = deps.indexFactory.getActiveIndex()
  await activeIndex.ensure()
  const activeGen = await deps.store.ensureActiveGeneration({
    workspaceId: scope.workspaceId, indexName: DEFAULT_INDEX_NAME, namespace: activeIndex.info.namespace,
    modelFingerprint: activeIndex.info.modelFingerprint, dims: activeIndex.info.dims, nowIso: deps.clock.now().toISOString(),
  })
  const nextGenNo = activeGen.generation + 1
  const nextIndex = await deps.indexFactory.openGeneration(nextGenNo)
  await nextIndex.ensure()
  await deps.store.createBuildingGeneration({
    workspaceId: scope.workspaceId, indexName: DEFAULT_INDEX_NAME, generation: nextGenNo,
    namespace: nextIndex.info.namespace, modelFingerprint: nextIndex.info.modelFingerprint,
    dims: nextIndex.info.dims, nowIso: deps.clock.now().toISOString(),
  })
  return { activeIndex, activeGen, nextIndex, nextGenNo }
}

async function executeRebuildGeneration(
  deps: CreateIndexServiceDeps,
  params: {
    readonly scope: WorkspaceScope
    readonly options: RebuildGenerationOptions
    readonly indexAllLive: IndexService["indexAllLive"]
  },
): Promise<{ readonly newGeneration: number; readonly droppedGeneration: number; readonly indexed: number }> {
  const { scope, options, indexAllLive } = params
  const leaseName = `index:${scope.workspaceId}:${DEFAULT_INDEX_NAME}`
  const ownerId = `rebuild:${scope.requestId}`
  const lease = await deps.leases.acquire(leaseName, ownerId, INDEX_LEASE_TTL_MS)
  if (!lease) throw new Error(`Index rebuild lease already held: ${leaseName}`)
  try {
    const { activeIndex, activeGen, nextIndex, nextGenNo } = await prepareNextGeneration(deps, scope)
    const buildRes = await indexAllLive(scope, {
      targetIndex: nextIndex,
      signal: options.signal,
      onAfterBatch: options.onBatchBuilt ? () => options.onBatchBuilt?.() : undefined,
    })

    // Switch active generation BEFORE dropping old generation (AC-40)
    await deps.store.switchActiveGeneration({
      workspaceId: scope.workspaceId,
      indexName: DEFAULT_INDEX_NAME,
      oldGeneration: activeGen.generation,
      newGeneration: nextGenNo,
    })
    deps.indexFactory.setActiveIndex(nextIndex)

    // Drop switched-out old generation
    await activeIndex.drop({ namespace: activeIndex.info.namespace })

    return { newGeneration: nextGenNo, droppedGeneration: activeGen.generation, indexed: buildRes.indexed }
  } finally {
    await deps.leases.release(leaseName, ownerId, lease.epoch)
  }
}

export function createIndexService(deps: CreateIndexServiceDeps): IndexService {
  const batchSize = Math.max(1, deps.batchSize)

  const indexAllLive = async (scope: WorkspaceScope, options: IndexBatchOptions & { readonly targetIndex?: SearchIndex } = {}) => {
    const idx = options.targetIndex ?? deps.indexFactory.getActiveIndex()
    await idx.ensure()
    const corpusId = await deps.store.getCorpusId()
    const res = await upsertBatchedItems({
      index: idx, corpusId, scope, blobs: deps.blobs, aliases: deps.aliases, batchSize,
      signal: options.signal, onAfterBatch: options.onAfterBatch,
      fetchBatch: (afterId) => deps.store.listLiveItemsBatch({ workspaceId: scope.workspaceId, afterId, limit: batchSize }),
    })
    if (!res.canceled) {
      await backfillOrRebuildPageText({
        index: idx,
        store: deps.store,
        blobs: deps.blobs,
        hasher: deps.hasher,
        corpusId,
        scope,
        mode: "rebuild",
      })
    }
    return res
  }

  const rebuildGeneration: IndexService["rebuildGeneration"] = (scope, options = {}) =>
    executeRebuildGeneration(deps, { scope, options, indexAllLive })

  return {
    indexKeywordForVersion: (scope, documentVersionId, options = {}) => executeKeywordIndex(deps, batchSize, { scope, documentVersionId, options }),
    indexVectorsForVersion: (scope, documentVersionId, options = {}) => executeVectorIndex(deps, batchSize, { scope, documentVersionId, options }),
    async indexImagesForVersion(scope, documentVersionId, options = {}) {
      if (!deps.indexImagesEnabled && !options.forceEnabled) return { imageState: "disabled" }
      return runImageEmbedForVersion(deps, { scope, documentVersionId, generation: deps.indexFactory.getActiveIndex().info.generation })
    },
    async retireVersionDocs(scope, documentVersionId) {
      const idx = deps.indexFactory.getActiveIndex()
      await idx.ensure()
      const docIds = await deps.store.listVersionItemIds(scope.workspaceId, documentVersionId)
      const deletedItems = docIds.length === 0 ? 0 : (await idx.deleteDocs(docIds)).deleted
      await idx.deletePageSpansByVersions?.(scope.workspaceId, [documentVersionId])
      return { deleted: deletedItems }
    },
    async reconcile(scope) {
      const active = deps.indexFactory.getActiveIndex()
      const rebuildCheck = await active.needsRebuild?.()
      if (rebuildCheck?.required) {
        const rebuilt = await rebuildGeneration(scope)
        await deps.store.reconcileCorpusStats(scope.workspaceId, deps.clock.now().toISOString())
        return {
          added: rebuilt.indexed,
          deleted: 0,
          rebuilt: true,
          newGeneration: rebuilt.newGeneration,
          droppedGeneration: rebuilt.droppedGeneration,
        }
      }
      const res = await runReconcilePass(deps, scope, batchSize)
      const corpusId = await deps.store.getCorpusId()
      await backfillOrRebuildPageText({
        index: active,
        store: deps.store,
        blobs: deps.blobs,
        hasher: deps.hasher,
        corpusId,
        scope,
        mode: "backfill",
      })
      return res
    },
    async indexPageTextForVersion(scope, documentVersionId, options = {}) {
      const idx = options.targetIndex ?? deps.indexFactory.getActiveIndex()
      await idx.ensure()
      const corpusId = await deps.store.getCorpusId()
      return indexVersionPageText({
        index: idx,
        store: deps.store,
        blobs: deps.blobs,
        hasher: deps.hasher,
        corpusId,
        scope,
        documentVersionId,
      })
    },
    async rebuildPageTextIndex(scope, options = {}) {
      const idx = options.targetIndex ?? deps.indexFactory.getActiveIndex()
      await idx.ensure()
      const corpusId = await deps.store.getCorpusId()
      return backfillOrRebuildPageText({
        index: idx,
        store: deps.store,
        blobs: deps.blobs,
        hasher: deps.hasher,
        corpusId,
        scope,
        mode: options.mode ?? "rebuild",
      })
    },
    indexAllLive,
    rebuildGeneration,
  }
}
