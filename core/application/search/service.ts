import type { PrivacyLevel } from "../../domain/ai/privacy"
import type { Hasher, Id } from "../../domain/ids"
import { encodeCursor, type CursorSigner } from "../../domain/search/cursor"
import { normalizeQuery } from "../../domain/search/normalize"
import { groupBySource } from "../../domain/search/rrf"
import { shouldAbstain, type StrengthCalibration } from "../../domain/search/strength"
import type { Principal } from "../local/principal"
import type { EmbedCache } from "../ports/embed-cache"
import type { Gateway, UsageMeter } from "../ports/gateway"
import type { Candidate, IndexFilter, SearchIndex } from "../ports/search-index"
import {
  embedQueryVector,
  fuseArmsToRanked,
  maybeRerankTopCandidates,
  principalWorkspaceId,
  runKeywordArm,
} from "./arms"
import {
  buildHitDto,
  buildIndexFilter,
  executeSimilarSearch,
  hydrateWithReplenishment,
  parseBrowseCursor,
  parseSearchOffset,
} from "./hydrate"
import type {
  BrowseItemsInput,
  BrowseItemsResponseDto,
  DegradedReason,
  SearchCatalogStore,
  SearchDocumentGroupDto,
  SearchHitDto,
  SearchMode,
  SearchRequestInput,
  SearchResponseDto,
  SuggestResponseDto,
} from "./types"

export type { SearchCatalogStore } from "./types"

export const SEARCH_DEPTH_CAP = 200
export const MAX_PAGE_LIMIT = 100
export const DEFAULT_PAGE_LIMIT = 24
export const MAX_REPLENISH_ROUNDS = 3

export interface SearchService {
  search(principal: Principal, input: SearchRequestInput, ctx: { readonly requestId: string }): Promise<SearchResponseDto>
  suggest(principal: Principal, prefix: string): Promise<SuggestResponseDto>
  browseItems(principal: Principal, input: BrowseItemsInput, ctx: { readonly requestId: string }): Promise<BrowseItemsResponseDto>
  hasLiveItems(principal: Principal): Promise<boolean>
}

export interface CreateSearchServiceDeps {
  readonly getActiveIndex: () => SearchIndex
  readonly catalog: SearchCatalogStore
  readonly calibration: StrengthCalibration
  readonly cursorSigner: CursorSigner
  readonly aliases: Readonly<Record<string, string>>
  readonly gateway?: Gateway
  readonly usageMeter?: UsageMeter
  readonly embedCache?: EmbedCache
  readonly hasher?: Hasher
  readonly privacyLevel?: PrivacyLevel
}

async function runVectorArmWithDegradation(params: {
  readonly deps: CreateSearchServiceDeps
  readonly index: SearchIndex
  readonly principal: Principal
  readonly mode: SearchMode
  readonly text: string
  readonly filter: IndexFilter
  readonly fetchLimit: number
  readonly requestId: string
}): Promise<{
  readonly candidates: readonly Candidate[]
  readonly degraded: boolean
  readonly degradedReason: DegradedReason | null
  readonly effectiveMode: SearchMode
}> {
  try {
    const qVec = await embedQueryVector({
      deps: params.deps, principal: params.principal, text: params.text,
      dims: params.index.info.dims, requestId: params.requestId,
    })
    const vRes = await params.index.queryVector({ vector: qVec, arm: "vector", filter: params.filter, limit: params.fetchLimit })
    return { candidates: vRes.candidates, degraded: false, degradedReason: null, effectiveMode: params.mode }
  } catch (err) {
    const isTimeout = err instanceof Error && (err as { readonly code?: string }).code === "vector_timeout"
    if (params.mode === "hybrid") {
      return { candidates: [], degraded: true, degradedReason: isTimeout ? "timeout" : "semantic_unavailable", effectiveMode: "keyword" }
    }
    return { candidates: [], degraded: true, degradedReason: "semantic_unavailable", effectiveMode: params.mode }
  }
}

function compareEditionPeriodDesc(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return b.localeCompare(a)
}

export function buildDocumentGroups(hits: readonly SearchHitDto[]): readonly SearchDocumentGroupDto[] {
  const grouped = groupBySource(hits.map((h) => ({ hit: h, sourceKey: h.documentId })))
  return grouped
    .map((g, rank) => {
      const first = g.rows[0].hit
      return {
        rank,
        group: {
          documentId: g.sourceKey as Id<"doc">,
          documentTitle: first.documentTitle,
          publisherName: first.publisherName,
          seriesName: first.seriesName,
          editionLabel: first.editionLabel,
          editionPeriod: first.editionPeriod,
          hits: g.rows.map((r) => r.hit),
        },
      }
    })
    .toSorted((a, b) => compareEditionPeriodDesc(a.group.editionPeriod, b.group.editionPeriod) || a.rank - b.rank)
    .map((entry) => entry.group)
}

async function runSearchArms(params: {
  readonly deps: CreateSearchServiceDeps
  readonly index: SearchIndex
  readonly principal: Principal
  readonly mode: SearchMode
  readonly queryText: string
  readonly expandedText: string
  readonly isBrowse: boolean
  readonly filter: IndexFilter
  readonly fetchLimit: number
  readonly requestId: string
}) {
  const emptyKw = { candidates: [] as readonly Candidate[], orFallbackIds: new Set<Id<"itv">>(), totalExact: 0 }
  const needKw = (params.mode === "keyword" || params.mode === "hybrid") && !params.isBrowse
  const needVec = (params.mode === "hybrid" || params.mode === "semantic") && !params.isBrowse
  const [kwRes, vecRes] = await Promise.all([
    needKw ? runKeywordArm({ index: params.index, queryText: params.queryText, expandedText: params.expandedText, filter: params.filter, fetchLimit: params.fetchLimit }) : Promise.resolve(emptyKw),
    needVec
      ? runVectorArmWithDegradation({
          deps: params.deps, index: params.index, principal: params.principal, mode: params.mode,
          text: params.expandedText, filter: params.filter, fetchLimit: params.fetchLimit, requestId: params.requestId,
        })
      : Promise.resolve({ candidates: [] as readonly Candidate[], degraded: false, degradedReason: null as DegradedReason | null, effectiveMode: params.mode }),
  ])
  return { kwRes, vecRes }
}

function resolveDegradationState(params: {
  readonly vecRes: { readonly degraded: boolean; readonly degradedReason: DegradedReason | null; readonly effectiveMode: SearchMode }
  readonly isBrowse: boolean
  readonly coverage: { readonly vectorReady: number; readonly total: number }
}): { readonly degraded: boolean; readonly degradedReason: DegradedReason | null; readonly effectiveMode: SearchMode } {
  const { vecRes, isBrowse, coverage } = params
  if (vecRes.effectiveMode === "semantic" && !vecRes.degraded && !isBrowse && coverage.total > 0 && coverage.vectorReady < coverage.total) {
    return { degraded: true, degradedReason: "index_building", effectiveMode: vecRes.effectiveMode }
  }
  return vecRes
}

function finalizeSearchResponse(params: {
  readonly hits: readonly SearchHitDto[]
  readonly input: SearchRequestInput
  readonly effectiveMode: SearchMode
  readonly degraded: boolean
  readonly degradedReason: DegradedReason | null
  readonly droppedRatio: number
  readonly kwTotalExact: number
  readonly rankedCount: number
  readonly hydratedRes: { readonly nextOffset: number; readonly exhausted: boolean }
  readonly facets: SearchResponseDto["facets"]
  readonly coverage: SearchResponseDto["meta"]["coverage"]
  readonly isBrowse: boolean
  readonly requestId: string
  readonly cursorSigner: CursorSigner
}): SearchResponseDto {
  const totalExact = params.effectiveMode === "keyword" && !params.degraded
  const totalValue = totalExact ? params.kwTotalExact : params.rankedCount
  const reachedDepthCap = params.hydratedRes.nextOffset >= SEARCH_DEPTH_CAP && totalValue > SEARCH_DEPTH_CAP
  const hasMore = !reachedDepthCap && !params.hydratedRes.exhausted && params.hydratedRes.nextOffset < SEARCH_DEPTH_CAP
  const nextCursor = hasMore ? encodeCursor({ kind: "search", offset: params.hydratedRes.nextOffset }, params.cursorSigner) : null
  const groups = params.input.groupBy === "document" ? buildDocumentGroups(params.hits) : undefined
  return {
    data: params.hits, ...(groups ? { groups } : {}), page: { nextCursor, hasMore }, facets: params.facets,
    meta: {
      mode: params.effectiveMode, degraded: params.degraded, degradedReason: params.degradedReason,
      total: { value: totalValue, exact: totalExact }, depthLimited: reachedDepthCap,
      coverage: params.coverage, droppedRatio: params.droppedRatio,
      abstained: shouldAbstain(params.hits, params.isBrowse), requestId: params.requestId,
    },
  }
}

async function executeSearch(
  deps: CreateSearchServiceDeps,
  params: { readonly principal: Principal; readonly input: SearchRequestInput; readonly requestId: string },
): Promise<SearchResponseDto> {
  const { principal, input, requestId } = params
  if (input.similarTo) {
    return executeSimilarSearch({
      index: deps.getActiveIndex(), catalog: deps.catalog, calibration: deps.calibration,
      cursorSigner: deps.cursorSigner, principal, input: { ...input, similarTo: input.similarTo },
      requestId, limits: { depthCap: SEARCH_DEPTH_CAP, maxPage: MAX_PAGE_LIMIT, defaultPage: DEFAULT_PAGE_LIMIT },
    })
  }
  const index = deps.getActiveIndex()
  await index.ensure()
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, input.limit ?? DEFAULT_PAGE_LIMIT))
  const offset = parseSearchOffset(input.cursor, deps.cursorSigner)
  const workspaceId = principalWorkspaceId(principal)
  const normalized = normalizeQuery(input.q ?? "", deps.aliases)
  const isBrowse = normalized.normalized.length === 0
  const fetchLimit = Math.min(SEARCH_DEPTH_CAP + 40, Math.max(offset + limit * 4, 60))

  const [facets, coverage, armRes] = await Promise.all([
    deps.catalog.facetCounts(workspaceId, input.filters),
    deps.catalog.getCoverage(workspaceId, input.filters),
    runSearchArms({ deps, index, principal, mode: input.mode ?? "keyword", queryText: normalized.normalized, expandedText: normalized.expanded, isBrowse, filter: buildIndexFilter(workspaceId, input.filters), fetchLimit, requestId }),
  ])

  let { degraded, degradedReason } = resolveDegradationState({ vecRes: armRes.vecRes, isBrowse, coverage })
  const { effectiveMode } = armRes.vecRes
  let ranked = fuseArmsToRanked({ kwCandidates: armRes.kwRes.candidates, vecCandidates: armRes.vecRes.candidates, orFallbackIds: armRes.kwRes.orFallbackIds, mode: effectiveMode })
  if (effectiveMode === "hybrid" && !degraded && ranked.length >= 2) {
    ranked = [...(await maybeRerankTopCandidates({ deps, principal, queryText: normalized.normalized, isParaphrase: normalized.isParaphraseShaped, candidates: ranked, requestId })).candidates]
  }

  const hydratedRes = await hydrateWithReplenishment({
    catalog: deps.catalog, workspaceId, collectionId: input.filters?.collectionId,
    documentVersionIds: input.filters?.documentVersionIds,
    candidates: ranked.slice(0, SEARCH_DEPTH_CAP), offset,
    limit: Math.min(limit, Math.max(0, SEARCH_DEPTH_CAP - offset)), maxRounds: MAX_REPLENISH_ROUNDS,
  })
  const droppedRatio =
    hydratedRes.totalConsidered > 0
      ? Math.round((hydratedRes.totalDropped / hydratedRes.totalConsidered) * 1e6) / 1e6
      : 0
  if (droppedRatio > 0.5) {
    degraded = true
    degradedReason = "index_stale"
  }
  return finalizeSearchResponse({
    hits: hydratedRes.hydrated.map((entry) => buildHitDto(entry, deps.calibration)),
    input, effectiveMode, degraded, degradedReason, droppedRatio, kwTotalExact: armRes.kwRes.totalExact,
    rankedCount: ranked.length, hydratedRes, facets, coverage, isBrowse, requestId, cursorSigner: deps.cursorSigner,
  })
}

export function createSearchService(deps: CreateSearchServiceDeps): SearchService {
  return {
    search: (principal, input, ctx) => executeSearch(deps, { principal, input, requestId: ctx.requestId }),
    async suggest(principal, prefix): Promise<SuggestResponseDto> {
      const cleaned = prefix.trim()
      if (cleaned.length === 0) return { suggestions: [] }
      return { suggestions: (await deps.catalog.listSuggestions(principalWorkspaceId(principal), cleaned, 8)).slice(0, 8) }
    },
    async browseItems(principal, input, ctx): Promise<BrowseItemsResponseDto> {
      const workspaceId = principalWorkspaceId(principal)
      const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, input.limit ?? DEFAULT_PAGE_LIMIT))
      const [pageRes, facets] = await Promise.all([
        deps.catalog.browseLiveItems({ workspaceId, filters: input.filters, afterId: parseBrowseCursor(input.cursor, deps.cursorSigner), limit }),
        deps.catalog.facetCounts(workspaceId, input.filters),
      ])
      const nextCursor = pageRes.nextCursorId ? encodeCursor({ kind: "browse", lastId: pageRes.nextCursorId }, deps.cursorSigner) : null
      return {
        data: pageRes.items.map((item) => ({
          itemId: item.itemId, itemVersionId: item.itemVersionId, documentId: item.documentId,
          documentVersionId: item.documentVersionId, documentTitle: item.documentTitle,
          publisherName: item.publisherName, seriesName: item.seriesName,
          editionLabel: item.editionLabel, editionPeriod: item.editionPeriod,
          pageNo: item.pageNo, ordinal: item.ordinal, kind: item.kind, title: item.title, caption: item.caption, summary: item.summary,
        })),
        page: { nextCursor, hasMore: nextCursor !== null },
        facets,
        meta: { requestId: ctx.requestId },
      }
    },
    async hasLiveItems(principal): Promise<boolean> {
      const workspaceId = principalWorkspaceId(principal)
      if (deps.catalog.hasLiveItems) return deps.catalog.hasLiveItems(workspaceId)
      const res = await deps.catalog.browseLiveItems({ workspaceId, afterId: null, limit: 1 })
      return res.items.length > 0
    },
  }
}
