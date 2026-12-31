import type { Id } from "../../domain/ids"
import type { PageContextBox } from "../../domain/search/page-context"
import type { WorkspaceScope } from "../ports/catalog"
import type { SearchIndex } from "../ports/search-index"

export interface IndexableItemRow {
  readonly itemVersionId: Id<"itv">
  readonly itemId: Id<"itm">
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly kind: "chart" | "table"
  readonly seriesId?: Id<"pser">
  readonly publisherId?: Id<"pub">
  readonly documentLocator?: string
  readonly documentTitle?: string
  readonly publisherName?: string
  readonly seriesName?: string
  readonly editionLabel?: string
  readonly editionPeriod?: string
  readonly title: string
  readonly caption: string
  readonly seriesNames: string
  readonly axisLabels: string
  readonly headers: string
  readonly cells: string
  readonly summary: string
  readonly pageContext: string
  readonly pageTextSha256?: string | null
  readonly bbox?: PageContextBox | null
  readonly searchText: string
}

export interface IndexGenerationRecord {
  readonly workspaceId: Id<"ws">
  readonly indexName: string
  readonly generation: number
  readonly namespace: string
  readonly state: "building" | "active" | "retired"
  readonly modelFingerprint: string
  readonly dims: number
}

export interface IndexStateUpdate {
  readonly workspaceId: Id<"ws">
  readonly documentVersionId: Id<"dv">
  readonly indexName: string
  readonly generation: number
  readonly keywordState?: "pending" | "ready" | "failed"
  readonly vectorState?: "pending" | "ready" | "failed" | "disabled"
  readonly imageState?: "pending" | "ready" | "failed" | "disabled"
  readonly indexedDocs?: number
  readonly lastError?: string | null
  readonly updatedAt: string
}

export interface IndexCatalogStore {
  getCorpusId(): Promise<string>
  listVersionItemsBatch(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly afterId: Id<"itv"> | null
    readonly limit: number
  }): Promise<readonly IndexableItemRow[]>
  listLiveItemsBatch(params: {
    readonly workspaceId: Id<"ws">
    readonly afterId: Id<"itv"> | null
    readonly limit: number
  }): Promise<readonly IndexableItemRow[]>
  listVersionItemIds(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly Id<"itv">[]>
  listSupersededVersionItemIds?(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly Id<"itv">[]>
  listLiveItemIds(workspaceId: Id<"ws">): Promise<readonly Id<"itv">[]>
  getItemsByIds(workspaceId: Id<"ws">, ids: readonly Id<"itv">[]): Promise<readonly IndexableItemRow[]>
  upsertIndexState(update: IndexStateUpdate): Promise<void>
  ensureActiveGeneration(params: {
    readonly workspaceId: Id<"ws">
    readonly indexName: string
    readonly namespace: string
    readonly modelFingerprint: string
    readonly dims: number
    readonly nowIso: string
  }): Promise<IndexGenerationRecord>
  createBuildingGeneration(params: {
    readonly workspaceId: Id<"ws">
    readonly indexName: string
    readonly generation: number
    readonly namespace: string
    readonly modelFingerprint: string
    readonly dims: number
    readonly nowIso: string
  }): Promise<IndexGenerationRecord>
  switchActiveGeneration(params: {
    readonly workspaceId: Id<"ws">
    readonly indexName: string
    readonly oldGeneration: number
    readonly newGeneration: number
  }): Promise<void>
  getRollbackRetentionInfo(
    workspaceId: Id<"ws">,
    documentVersionId: Id<"dv">,
  ): Promise<{
    readonly state: string
    readonly supersededRank: number
    readonly hasRetainedBlobs: boolean
  } | null>
  reconcileCorpusStats(workspaceId: Id<"ws">, atIso: string): Promise<void>
}

export interface IndexGenerationFactory {
  getActiveIndex(): SearchIndex
  openGeneration(generation: number): Promise<SearchIndex>
  setActiveIndex(index: SearchIndex): void
}

export interface IndexBatchOptions {
  readonly signal?: AbortSignal
  readonly onAfterBatch?: (batchCount: number) => void | Promise<void>
}

export interface RebuildGenerationOptions {
  readonly signal?: AbortSignal
  readonly onBatchBuilt?: () => void | Promise<void>
}

export interface IndexService {
  indexKeywordForVersion(
    scope: WorkspaceScope,
    documentVersionId: Id<"dv">,
    options?: IndexBatchOptions & { readonly targetIndex?: SearchIndex; readonly vectorPending?: boolean },
  ): Promise<{ readonly indexed: number; readonly canceled: boolean }>
  indexVectorsForVersion(
    scope: WorkspaceScope,
    documentVersionId: Id<"dv">,
    options?: IndexBatchOptions & { readonly targetIndex?: SearchIndex },
  ): Promise<{ readonly embedded: number; readonly cacheHits: number; readonly vectorState: "ready" | "failed" | "disabled"; readonly canceled: boolean }>
  indexImagesForVersion(
    scope: WorkspaceScope,
    documentVersionId: Id<"dv">,
    options?: { readonly forceEnabled?: boolean },
  ): Promise<{ readonly imageState: "ready" | "failed" | "disabled" }>
  retireVersionDocs(scope: WorkspaceScope, documentVersionId: Id<"dv">): Promise<{ readonly deleted: number }>
  reconcile(scope: WorkspaceScope): Promise<{
    readonly added: number
    readonly deleted: number
    readonly rebuilt?: boolean
    readonly newGeneration?: number
    readonly droppedGeneration?: number
  }>
  indexAllLive(
    scope: WorkspaceScope,
    options?: IndexBatchOptions & { readonly targetIndex?: SearchIndex },
  ): Promise<{ readonly indexed: number; readonly canceled: boolean }>
  rebuildGeneration(
    scope: WorkspaceScope,
    options?: RebuildGenerationOptions,
  ): Promise<{ readonly newGeneration: number; readonly droppedGeneration: number; readonly indexed: number }>
}
