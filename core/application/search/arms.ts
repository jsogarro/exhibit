import type { PrivacyLevel } from "../../domain/ai/privacy"
import type { RouteDecision } from "../../domain/ai/route"
import type { Hasher, Id } from "../../domain/ids"
import { buildFtsFallbackQueries } from "../../domain/search/fts-query"
import { BM25_WEIGHT, fuseWithScores, RRF_K } from "../../domain/search/rrf"
import { prepareEmbedTextRoute } from "../ai/embed-text"
import type { Principal } from "../local/principal"
import type { EmbedCache } from "../ports/embed-cache"
import type { Gateway, UsageMeter } from "../ports/gateway"
import type { Candidate, IndexFilter, MatchedField, SearchIndex } from "../ports/search-index"
import type { SearchMode } from "./types"

const RERANK_TIMEOUT_MS = 200
const RERANK_TOP_N = 30
const RERANK_MARGIN_EPS = 0.004

export interface SearchArmDeps {
  readonly gateway?: Gateway
  readonly usageMeter?: UsageMeter
  readonly embedCache?: EmbedCache
  readonly hasher?: Hasher
  readonly privacyLevel?: PrivacyLevel
}

export interface RankedCandidate {
  readonly docId: Id<"itv">
  readonly score: number
  readonly bm25Rank: number | null
  readonly bm25Score: number
  readonly vectorCosine: number | null
  readonly rerankScore: number | null
  readonly orFallbackOnly: boolean
  readonly matchedOn: readonly MatchedField[]
}

interface RerankItem {
  readonly index: number
  readonly relevance_score: number
}

export function principalWorkspaceId(principal: Principal): Id<"ws"> {
  return principal.kind === "system" ? principal.actAs.workspaceId : principal.workspaceId
}

function parseSingleEmbedding(raw: unknown, dims: number): Float32Array {
  if (!raw || typeof raw !== "object" || !("embeddings" in raw)) throw new Error("Invalid embedding response")
  const list = (raw as { readonly embeddings?: unknown }).embeddings
  if (!Array.isArray(list) || list.length === 0 || !Array.isArray(list[0]) || list[0].length !== dims) {
    throw new Error(`Expected single ${String(dims)}-dim embedding`)
  }
  return new Float32Array((list[0] as readonly unknown[]).map((v) => Number(v)))
}

function parseRerankResults(raw: unknown): readonly RerankItem[] {
  if (!raw || typeof raw !== "object" || !("results" in raw)) return []
  const items = (raw as { readonly results?: unknown }).results
  if (!Array.isArray(items)) return []
  const out: RerankItem[] = []
  for (const item of items) {
    if (item && typeof item === "object" && typeof (item as RerankItem).index === "number" && typeof (item as RerankItem).relevance_score === "number") {
      out.push({ index: (item as RerankItem).index, relevance_score: (item as RerankItem).relevance_score })
    }
  }
  return out
}

export async function embedQueryVector(params: {
  readonly deps: SearchArmDeps
  readonly principal: Principal
  readonly text: string
  readonly dims: number
  readonly requestId: string
}): Promise<Float32Array> {
  const { deps, principal, text, dims, requestId } = params
  if (!deps.gateway || !deps.usageMeter || !deps.hasher) throw new Error("Gateway not configured for vector search")
  const workspaceId = principalWorkspaceId(principal)
  const privacy = deps.privacyLevel ?? "no_train"
  const { decision, routeReq, texts } = prepareEmbedTextRoute({
    gateway: deps.gateway,
    workspaceId,
    privacy,
    maxCostUsd: 1,
    texts: [text],
  })
  const embedText = texts[0]
  const inputSha256 = deps.hasher.sha256(embedText)
  const cached = await deps.embedCache?.get({ workspaceId, model: decision.model, dims, inputSha256 })
  if (cached?.length === dims) return cached

  const reserved = await deps.usageMeter.reserve(principal, null, "embed.text", Math.max(100, Math.round(decision.costCeilingUsd * 1_000_000)))
  if (!reserved.ok) throw new Error(`Query embedding budget denied: ${reserved.reason}`)
  const res = await deps.gateway.call<Float32Array>(
    routeReq,
    { kind: "embeddings", input: [embedText], ...(decision.params.dimensions === undefined ? {} : { dimensions: dims }) },
    (raw) => parseSingleEmbedding(raw, dims),
    { signal: new AbortController().signal, reservation: reserved.reservation, source: "web", requestId },
  )
  await deps.embedCache?.put({ workspaceId, model: decision.model, dims, inputSha256, vector: res.value })
  return res.value
}

function appendUniqueCandidates(params: {
  readonly target: Candidate[]
  readonly seen: Set<Id<"itv">>
  readonly incoming: readonly Candidate[]
  readonly markFallback?: Set<Id<"itv">>
}): void {
  for (const c of params.incoming) {
    if (params.seen.has(c.docId)) continue
    params.seen.add(c.docId)
    params.markFallback?.add(c.docId)
    params.target.push(c)
  }
}

export async function runKeywordArm(params: {
  readonly index: SearchIndex
  readonly queryText: string
  readonly expandedText?: string
  readonly filter: IndexFilter
  readonly fetchLimit: number
}): Promise<{
  readonly candidates: readonly Candidate[]
  readonly orFallbackIds: ReadonlySet<Id<"itv">>
  readonly totalExact: number
}> {
  const queries = buildFtsFallbackQueries(params.queryText)
  if (!queries.primary) return { candidates: [], orFallbackIds: new Set(), totalExact: 0 }

  const andRes = await params.index.queryText({ text: params.queryText, operator: "AND", filter: params.filter, limit: params.fetchLimit })
  const seen = new Set(andRes.candidates.map((c) => c.docId))
  const orFallbackIds = new Set<Id<"itv">>()
  const combined = [...andRes.candidates]
  let totalExact = andRes.totalExact ?? andRes.candidates.length

  if (params.expandedText && params.expandedText !== params.queryText && combined.length < params.fetchLimit) {
    const expRes = await params.index.queryText({ text: params.expandedText, operator: "AND", filter: params.filter, limit: params.fetchLimit })
    appendUniqueCandidates({ target: combined, seen, incoming: expRes.candidates })
    totalExact = andRes.candidates.length === 0 ? (expRes.totalExact ?? combined.length) : Math.max(totalExact, combined.length)
  }

  if (queries.fallback && combined.length < params.fetchLimit) {
    const orRes = await params.index.queryText({ text: params.queryText, operator: "OR", filter: params.filter, limit: params.fetchLimit })
    appendUniqueCandidates({ target: combined, seen, incoming: orRes.candidates, markFallback: orFallbackIds })
    if (andRes.candidates.length === 0) totalExact = orRes.totalExact ?? combined.length
    else if (orRes.totalExact !== undefined) totalExact = Math.max(totalExact, orRes.totalExact)
  }

  return { candidates: combined, orFallbackIds, totalExact }
}

function buildMatchedOnList(kwFields: readonly MatchedField[], hasVector: boolean): readonly MatchedField[] {
  const matchedOn: MatchedField[] = [...kwFields]
  if (hasVector && !matchedOn.includes("vector")) matchedOn.push("vector")
  return matchedOn
}

function selectFusionInputs(params: {
  readonly mode: SearchMode
  readonly kwIds: readonly Id<"itv">[]
  readonly vecIds: readonly Id<"itv">[]
}): { readonly lists: readonly (readonly Id<"itv">[])[]; readonly weights: readonly number[] } {
  if (params.mode === "keyword") return { lists: [params.kwIds], weights: [BM25_WEIGHT] }
  if (params.mode === "semantic") return { lists: [params.vecIds], weights: [1] }
  return { lists: [params.kwIds, params.vecIds], weights: [BM25_WEIGHT, 1] }
}

function pickFusedScore(mode: SearchMode, entryScore: number, scores: { readonly kw?: number; readonly vec?: number }): number {
  if (mode === "keyword") return scores.kw ?? entryScore
  if (mode === "semantic") return scores.vec ?? entryScore
  return entryScore
}

export function fuseArmsToRanked(params: {
  readonly kwCandidates: readonly Candidate[]
  readonly vecCandidates: readonly Candidate[]
  readonly orFallbackIds: ReadonlySet<Id<"itv">>
  readonly mode: SearchMode
}): RankedCandidate[] {
  const kwMap = new Map(params.kwCandidates.map((c, i) => [c.docId, { rank: i + 1, score: c.score, fields: c.matchedFields ?? [] }]))
  const vecMap = new Map(params.vecCandidates.map((c) => [c.docId, c.score]))
  const { lists, weights } = selectFusionInputs({
    mode: params.mode,
    kwIds: params.kwCandidates.map((c) => c.docId),
    vecIds: params.vecCandidates.map((c) => c.docId),
  })

  return fuseWithScores(lists, RRF_K, weights).map((entry) => {
    const kw = kwMap.get(entry.id)
    const vec = vecMap.get(entry.id)
    const score = pickFusedScore(params.mode, entry.score, { kw: kw?.score, vec })
    return {
      docId: entry.id,
      score: Math.round(score * 1e9) / 1e9,
      bm25Rank: kw?.rank ?? null,
      bm25Score: kw?.score ?? 0,
      vectorCosine: vec ?? null,
      rerankScore: null,
      orFallbackOnly: params.orFallbackIds.has(entry.id) && vec === undefined,
      matchedOn: buildMatchedOnList(kw?.fields ?? [], vec !== undefined),
    }
  })
}

function tryRouteRerank(deps: SearchArmDeps, workspaceId: Id<"ws">): RouteDecision | null {
  if (!deps.gateway) return null
  try {
    return deps.gateway.route({ workspaceId, task: "rerank", inputs: {}, constraints: { privacy: deps.privacyLevel ?? "no_train", maxCostUsd: 1 }, jobId: null })
  } catch {
    return null
  }
}

function reorderWithRerank(topSlice: readonly RankedCandidate[], items: readonly RerankItem[]): RankedCandidate[] {
  const reranked: RankedCandidate[] = []
  const used = new Set<number>()
  for (const item of items) {
    if (item.index >= 0 && item.index < topSlice.length && !used.has(item.index)) {
      used.add(item.index)
      reranked.push({ ...topSlice[item.index], rerankScore: item.relevance_score })
    }
  }
  for (let i = 0; i < topSlice.length; i += 1) {
    if (!used.has(i)) reranked.push(topSlice[i])
  }
  return reranked
}

export async function maybeRerankTopCandidates(params: {
  readonly deps: SearchArmDeps
  readonly principal: Principal
  readonly queryText: string
  readonly isParaphrase: boolean
  readonly candidates: readonly RankedCandidate[]
  readonly requestId: string
}): Promise<{ readonly candidates: readonly RankedCandidate[]; readonly rerankSkipped: boolean }> {
  const { deps, principal, queryText, isParaphrase, candidates, requestId } = params
  if (!deps.gateway || !deps.usageMeter || candidates.length < 2) return { candidates, rerankSkipped: false }
  if (!isParaphrase && Math.abs(candidates[0].score - candidates[1].score) > RERANK_MARGIN_EPS) {
    return { candidates, rerankSkipped: false }
  }
  const workspaceId = principalWorkspaceId(principal)
  const decision = tryRouteRerank(deps, workspaceId)
  if (!decision) return { candidates, rerankSkipped: false }

  const topSlice = candidates.slice(0, RERANK_TOP_N)
  const reserved = await deps.usageMeter.reserve(principal, null, "rerank", Math.max(100, Math.round(decision.costCeilingUsd * 1_000_000)))
  if (!reserved.ok) return { candidates, rerankSkipped: true }

  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, RERANK_TIMEOUT_MS)
  try {
    const rerankRes = await deps.gateway.call<readonly RerankItem[]>(
      { workspaceId, task: "rerank", inputs: {}, constraints: { privacy: deps.privacyLevel ?? "no_train", maxCostUsd: 1 }, jobId: null },
      { kind: "rerank", query: queryText, documents: topSlice.map((c) => c.docId), topN: topSlice.length },
      parseRerankResults,
      { signal: controller.signal, reservation: reserved.reservation, source: "web", requestId, deadlineMs: RERANK_TIMEOUT_MS },
    )
    if (rerankRes.value.length === 0) return { candidates, rerankSkipped: false }
    return { candidates: [...reorderWithRerank(topSlice, rerankRes.value), ...candidates.slice(RERANK_TOP_N)], rerankSkipped: false }
  } catch {
    return { candidates, rerankSkipped: true }
  } finally {
    clearTimeout(timer)
  }
}
