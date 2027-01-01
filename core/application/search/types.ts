import type { Id } from "../../domain/ids"
import type { HitStrength } from "../../domain/search/strength"
import type { MatchedField } from "../ports/search-index"

export type SearchMode = "keyword" | "hybrid" | "semantic"

export type DegradedReason = "semantic_unavailable" | "index_building" | "timeout" | "index_stale" | "rerank_skipped"

export interface SearchFilterInput {
  readonly kind?: "chart" | "table"
  readonly documentId?: Id<"doc">
  readonly documentVersionIds?: readonly Id<"dv">[]
  readonly publisherId?: Id<"pub">
  readonly seriesId?: Id<"pser">
  readonly editionFrom?: string
  readonly editionTo?: string
  readonly includeUndated?: boolean
  readonly collectionId?: Id<"col">
}

export interface SearchRequestInput {
  readonly q?: string
  readonly mode?: SearchMode
  readonly filters?: SearchFilterInput
  readonly groupBy?: "document"
  readonly similarTo?: Id<"itv">
  readonly limit?: number
  readonly cursor?: string
}

export interface HydratedSearchItem {
  readonly itemVersionId: Id<"itv">
  readonly itemId: Id<"itm">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly ordinal: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly caption: string | null
  readonly summary: string
  readonly cropSha256: string | null
  readonly pageImageSha256: string | null
  readonly status: "live"
  readonly vectorState: "ready" | "pending" | "failed" | "disabled"
}

export interface SearchHitDto {
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly caption: string | null
  readonly summary: string
  readonly score: number
  readonly matchedOn: readonly MatchedField[]
  readonly strength: HitStrength
  readonly indexState: "ready" | "keyword_only"
  readonly citation: {
    readonly documentId: Id<"doc">
    readonly documentVersionId: Id<"dv">
    readonly itemVersionId: Id<"itv">
    readonly pageNo: number
  }
}

export interface SearchDocumentGroupDto {
  readonly documentId: Id<"doc">
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly hits: readonly SearchHitDto[]
}

export interface SearchFacets {
  readonly kinds: { readonly chart: number; readonly table: number }
  readonly documents: readonly { readonly id: Id<"doc">; readonly title: string | null; readonly count: number }[]
  readonly publishers: readonly { readonly id: Id<"pub">; readonly name: string; readonly count: number }[]
  readonly series: readonly { readonly id: Id<"pser">; readonly publisherId: Id<"pub">; readonly name: string; readonly count: number }[]
  readonly editions: readonly { readonly period: string; readonly count: number }[]
}

export interface SearchCoverage {
  readonly keywordReady: number
  readonly vectorReady: number
  readonly total: number
}

export interface SearchResponseDto {
  readonly data: readonly SearchHitDto[]
  readonly groups?: readonly SearchDocumentGroupDto[]
  readonly page: {
    readonly nextCursor: string | null
    readonly hasMore: boolean
  }
  readonly facets: SearchFacets
  readonly meta: {
    readonly mode: SearchMode
    readonly degraded: boolean
    readonly degradedReason: DegradedReason | null
    readonly total: { readonly value: number; readonly exact: boolean }
    readonly depthLimited: boolean
    readonly coverage: SearchCoverage
    readonly droppedRatio: number
    readonly abstained: boolean
    readonly requestId: string
  }
}

export interface BrowseItemsInput {
  readonly filters?: SearchFilterInput
  readonly limit?: number
  readonly cursor?: string
}

export interface BrowseItemDto {
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly ordinal: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly caption: string | null
  readonly summary: string
}

export interface BrowseItemsResponseDto {
  readonly data: readonly BrowseItemDto[]
  readonly page: {
    readonly nextCursor: string | null
    readonly hasMore: boolean
  }
  readonly facets: SearchFacets
  readonly meta: {
    readonly requestId: string
  }
}

export interface SuggestResponseDto {
  readonly suggestions: readonly string[]
}

export interface SimilarSeedRecord {
  readonly itemVersionId: Id<"itv">
  readonly itemId: Id<"itm">
  readonly structuralText: string
  readonly vector: Float32Array | null
}

export type HydrateLiveOption =
  | Id<"col">
  | { readonly collectionId?: Id<"col">; readonly documentVersionIds?: readonly Id<"dv">[] }

export interface SearchCatalogStore {
  hydrateLive(
    workspaceId: Id<"ws">,
    ids: readonly Id<"itv">[],
    scope?: HydrateLiveOption,
  ): Promise<{ readonly items: readonly HydratedSearchItem[]; readonly dropped: number }>
  facetCounts(workspaceId: Id<"ws">, filters?: SearchFilterInput): Promise<SearchFacets>
  getCoverage(workspaceId: Id<"ws">, filters?: SearchFilterInput): Promise<SearchCoverage>
  listSuggestions(workspaceId: Id<"ws">, prefix: string, limit: number): Promise<readonly string[]>
  browseLiveItems(params: {
    readonly workspaceId: Id<"ws">
    readonly filters?: SearchFilterInput
    readonly afterId: Id<"itv"> | null
    readonly limit: number
  }): Promise<{ readonly items: readonly HydratedSearchItem[]; readonly nextCursorId: Id<"itv"> | null }>
  hasLiveItems?(workspaceId: Id<"ws">): Promise<boolean>
  getSimilarSeed(workspaceId: Id<"ws">, itemVersionId: Id<"itv">): Promise<SimilarSeedRecord | null>
  getFamilyItemIds(workspaceId: Id<"ws">, itemId: Id<"itm">): Promise<readonly Id<"itm">[]>
}
