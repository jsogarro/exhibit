import type { Id } from "../../domain/ids"
import { decodeCursor, encodeCursor, InvalidCursorError, type CursorSigner } from "../../domain/search/cursor"
import { classifyStrength, shouldAbstain, type StrengthCalibration } from "../../domain/search/strength"
import type { Principal } from "../local/principal"
import type { Candidate, IndexFilter, SearchIndex } from "../ports/search-index"
import { fuseArmsToRanked, principalWorkspaceId, runKeywordArm, type RankedCandidate } from "./arms"
import type {
  HydratedSearchItem,
  SearchCatalogStore,
  SearchFilterInput,
  SearchHitDto,
  SearchRequestInput,
  SearchResponseDto,
} from "./types"

export function buildIndexFilter(workspaceId: Id<"ws">, filters?: SearchFilterInput): IndexFilter {
  return {
    workspaceId,
    ...(filters?.kind ? { kinds: [filters.kind] } : {}),
    ...(filters?.documentId ? { documentIds: [filters.documentId] } : {}),
    ...(filters?.documentVersionIds === undefined ? {} : { documentVersionIds: filters.documentVersionIds }),
    ...(filters?.seriesId ? { seriesIds: [filters.seriesId] } : {}),
    ...(filters?.publisherId ? { publisherIds: [filters.publisherId] } : {}),
    ...(filters?.editionFrom || filters?.editionTo
      ? { editionPeriod: { from: filters.editionFrom, to: filters.editionTo, includeUndated: filters.includeUndated } }
      : {}),
  }
}

export function parseSearchOffset(cursor: string | undefined, signer: CursorSigner): number {
  if (!cursor) return 0
  const decoded = decodeCursor(cursor, signer)
  const offset = decoded.offset
  if (decoded.kind !== "search" || typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
    throw new InvalidCursorError()
  }
  return offset
}

export function parseBrowseCursor(cursor: string | undefined, signer: CursorSigner): Id<"itv"> | null {
  if (!cursor) return null
  const decoded = decodeCursor(cursor, signer)
  const lastId = decoded.lastId
  if (decoded.kind !== "browse" || typeof lastId !== "string" || lastId.length === 0) {
    throw new InvalidCursorError()
  }
  return lastId as Id<"itv">
}

function collectHydratedSlice(params: {
  readonly slice: readonly RankedCandidate[]
  readonly items: readonly HydratedSearchItem[]
  readonly out: { readonly cand: RankedCandidate; readonly item: HydratedSearchItem }[]
  readonly limit: number
}): void {
  const byId = new Map(params.items.map((item) => [item.itemVersionId, item]))
  for (const cand of params.slice) {
    if (params.out.length >= params.limit) break
    const item = byId.get(cand.docId)
    if (item) params.out.push({ cand, item })
  }
}

export async function hydrateWithReplenishment(params: {
  readonly catalog: SearchCatalogStore
  readonly workspaceId: Id<"ws">
  readonly collectionId?: Id<"col">
  readonly documentVersionIds?: readonly Id<"dv">[]
  readonly candidates: readonly RankedCandidate[]
  readonly offset: number
  readonly limit: number
  readonly maxRounds: number
}): Promise<{
  readonly hydrated: readonly { readonly cand: RankedCandidate; readonly item: HydratedSearchItem }[]
  readonly totalConsidered: number
  readonly totalDropped: number
  readonly firstRoundDroppedRatio: number
  readonly exhausted: boolean
  readonly nextOffset: number
}> {
  const hydrated: { readonly cand: RankedCandidate; readonly item: HydratedSearchItem }[] = []
  let cursorPos = params.offset
  let totalConsidered = 0
  let totalDropped = 0
  let firstRoundDroppedRatio = 0

  for (let round = 0; round < params.maxRounds && hydrated.length < params.limit && cursorPos < params.candidates.length; round += 1) {
    const needed = params.limit - hydrated.length
    const batchSize = round === 0 ? needed : Math.min(params.candidates.length - cursorPos, Math.max(needed * 5, 25))
    const slice = params.candidates.slice(cursorPos, cursorPos + batchSize)
    cursorPos += slice.length
    if (slice.length === 0) break

    const hydrateOpt =
      params.documentVersionIds === undefined
        ? params.collectionId
        : { collectionId: params.collectionId, documentVersionIds: params.documentVersionIds }
    const res = await params.catalog.hydrateLive(
      params.workspaceId,
      slice.map((c) => c.docId),
      hydrateOpt,
    )
    if (round === 0) firstRoundDroppedRatio = res.dropped / slice.length
    totalConsidered += slice.length
    totalDropped += res.dropped
    collectHydratedSlice({ slice, items: res.items, out: hydrated, limit: params.limit })
  }

  return { hydrated, totalConsidered, totalDropped, firstRoundDroppedRatio, exhausted: cursorPos >= params.candidates.length, nextOffset: cursorPos }
}

export function buildHitDto(
  entry: { readonly cand: RankedCandidate; readonly item: HydratedSearchItem },
  calibration: StrengthCalibration,
): SearchHitDto {
  const { cand, item } = entry
  const bm25Norm = cand.bm25Score > 0 ? Math.min(1, cand.bm25Score / (cand.bm25Score + 2)) : 0
  const strength = classifyStrength(
    {
      bm25Rank: cand.bm25Rank,
      bm25NormScore: bm25Norm,
      vectorCosine: cand.vectorCosine,
      armsAgreeing: cand.bm25Rank !== null && cand.vectorCosine !== null,
      rerankScore: cand.rerankScore,
      matchedTitleOrCells: cand.matchedOn.includes("title") || cand.matchedOn.includes("cells"),
      orFallbackOnly: cand.orFallbackOnly,
    },
    calibration,
  )
  return {
    itemId: item.itemId,
    itemVersionId: item.itemVersionId,
    documentId: item.documentId,
    documentVersionId: item.documentVersionId,
    documentTitle: item.documentTitle,
    publisherName: item.publisherName,
    seriesName: item.seriesName,
    editionLabel: item.editionLabel,
    editionPeriod: item.editionPeriod,
    pageNo: item.pageNo,
    kind: item.kind,
    title: item.title,
    caption: item.caption,
    summary: item.summary,
    score: cand.score,
    matchedOn: cand.matchedOn,
    strength,
    indexState: item.vectorState === "ready" ? "ready" : "keyword_only",
    citation: { documentId: item.documentId, documentVersionId: item.documentVersionId, itemVersionId: item.itemVersionId, pageNo: item.pageNo },
  }
}

async function fetchSimilarEntitled(params: {
  readonly index: SearchIndex
  readonly catalog: SearchCatalogStore
  readonly workspaceId: Id<"ws">
  readonly seed: { readonly itemVersionId: Id<"itv">; readonly itemId: Id<"itm">; readonly structuralText: string; readonly vector: Float32Array | null }
  readonly filter: IndexFilter
  readonly collectionId?: Id<"col">
  readonly fetchLimit: number
}): Promise<{ readonly cand: RankedCandidate; readonly item: HydratedSearchItem }[]> {
  const excludedFamily = new Set(await params.catalog.getFamilyItemIds(params.workspaceId, params.seed.itemId))
  excludedFamily.add(params.seed.itemId)
  const kwRes = await runKeywordArm({ index: params.index, queryText: params.seed.structuralText, filter: params.filter, fetchLimit: params.fetchLimit })
  const vecCandidates: readonly Candidate[] = params.seed.vector
    ? (await params.index.queryVector({ vector: params.seed.vector, arm: "vector", filter: params.filter, limit: params.fetchLimit })).candidates
    : []
  const fused = fuseArmsToRanked({ kwCandidates: kwRes.candidates, vecCandidates, orFallbackIds: kwRes.orFallbackIds, mode: params.seed.vector ? "hybrid" : "keyword" })
    .filter((c) => c.docId !== params.seed.itemVersionId)
  const similarOpt =
    params.filter.documentVersionIds === undefined
      ? params.collectionId
      : { collectionId: params.collectionId, documentVersionIds: params.filter.documentVersionIds }
  const hydratedAll = await params.catalog.hydrateLive(
    params.workspaceId,
    fused.map((c) => c.docId),
    similarOpt,
  )
  const liveById = new Map(hydratedAll.items.map((item) => [item.itemVersionId, item]))
  return fused.flatMap((cand) => {
    const item = liveById.get(cand.docId)
    return item && !excludedFamily.has(item.itemId) ? [{ cand, item }] : []
  })
}

export async function executeSimilarSearch(params: {
  readonly index: SearchIndex
  readonly catalog: SearchCatalogStore
  readonly calibration: StrengthCalibration
  readonly cursorSigner: CursorSigner
  readonly principal: Principal
  readonly input: SearchRequestInput & { readonly similarTo: Id<"itv"> }
  readonly requestId: string
  readonly limits: { readonly depthCap: number; readonly maxPage: number; readonly defaultPage: number }
}): Promise<SearchResponseDto> {
  await params.index.ensure()
  const limit = Math.min(params.limits.maxPage, Math.max(1, params.input.limit ?? params.limits.defaultPage))
  const offset = parseSearchOffset(params.input.cursor, params.cursorSigner)
  const workspaceId = principalWorkspaceId(params.principal)
  const filter = buildIndexFilter(workspaceId, params.input.filters)
  const [seed, facets, coverage] = await Promise.all([
    params.catalog.getSimilarSeed(workspaceId, params.input.similarTo),
    params.catalog.facetCounts(workspaceId, params.input.filters),
    params.catalog.getCoverage(workspaceId, params.input.filters),
  ])
  if (!seed) {
    return {
      data: [], page: { nextCursor: null, hasMore: false }, facets,
      meta: { mode: params.input.mode ?? "hybrid", degraded: false, degradedReason: null, total: { value: 0, exact: false }, depthLimited: false, coverage, droppedRatio: 0, abstained: true, requestId: params.requestId },
    }
  }
  const fetchLimit = Math.min(params.limits.depthCap + 40, offset + limit * 5 + 30)
  const entitled = await fetchSimilarEntitled({ index: params.index, catalog: params.catalog, workspaceId, seed, filter, collectionId: params.input.filters?.collectionId, fetchLimit })
  const hits = entitled.slice(offset, offset + limit).map((e) => buildHitDto(e, params.calibration))
  const hasMore = entitled.length > offset + hits.length && offset + hits.length < params.limits.depthCap
  const depthLimited = offset + hits.length >= params.limits.depthCap && entitled.length > offset + hits.length
  const nextCursor = hasMore ? encodeCursor({ kind: "search", offset: offset + hits.length }, params.cursorSigner) : null
  return {
    data: hits, page: { nextCursor, hasMore }, facets,
    meta: { mode: params.input.mode ?? "hybrid", degraded: false, degradedReason: null, total: { value: entitled.length, exact: false }, depthLimited, coverage, droppedRatio: 0, abstained: shouldAbstain(hits, false), requestId: params.requestId },
  }
}
