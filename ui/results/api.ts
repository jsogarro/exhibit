import type { UrlParams } from "../url/params"

export interface ResultHit {
  readonly itemId: string
  readonly itemVersionId: string
  readonly documentId: string
  readonly documentVersionId: string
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
}

export interface ResultGroup {
  readonly documentId: string
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly hits: readonly ResultHit[]
}

export interface Facets {
  readonly kinds: { readonly chart: number; readonly table: number }
  readonly documents: readonly { readonly id: string; readonly title: string | null; readonly count: number }[]
  readonly publishers: readonly { readonly id: string; readonly name: string; readonly count: number }[]
  readonly series: readonly { readonly id: string; readonly publisherId: string; readonly name: string; readonly count: number }[]
  readonly editions: readonly { readonly period: string; readonly count: number }[]
}

export type DegradedReason = "semantic_unavailable" | "index_building" | "timeout" | "index_stale" | "rerank_skipped"

export interface SearchMeta {
  readonly degraded: boolean
  readonly degradedReason: DegradedReason | null
  readonly total: { readonly value: number; readonly exact: boolean } | null
  readonly depthLimited: boolean
  readonly coverage: { readonly keywordReady: number; readonly vectorReady: number; readonly total: number } | null
  readonly abstained: boolean
}

// The wire shape of GET/POST /v1/search and GET /v1/items; browse omits most of `meta`.
export interface SearchPayload {
  readonly data: readonly ResultHit[]
  readonly groups?: readonly ResultGroup[]
  readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean }
  readonly facets: Facets
  readonly meta: Partial<SearchMeta> & { readonly requestId: string }
}

export type SearchRequest = Pick<UrlParams, "q" | "kind" | "publisher" | "series" | "doc" | "from" | "to" | "includeUndated" | "collection" | "group">

export interface PostOverrides {
  readonly mode?: "keyword" | "hybrid" | "semantic"
  readonly similarTo?: string
}

export const PAGE_SIZE = 24

export function requestKey(req: SearchRequest): string {
  return JSON.stringify([req.q ?? "", req.kind, req.publisher, req.series, req.doc, req.from, req.to, req.collection, req.group, req.includeUndated])
}

function editionEnd(req: SearchRequest): string | undefined {
  return req.includeUndated && req.to?.endsWith("-12") ? `${req.to}-31` : req.to
}

function filterParams(req: SearchRequest): [string, string][] {
  const pairs: [string, string | undefined][] = [
    ["kind", req.kind],
    ["publisher", req.publisher],
    ["series", req.series],
    ["documentId", req.doc],
    ["editionFrom", req.from],
    ["editionTo", editionEnd(req)],
    ["includeUndated", req.includeUndated],
    ["collectionId", req.collection],
  ]
  return pairs.filter((p): p is [string, string] => p[1] !== undefined)
}

export function keywordUrl(req: SearchRequest, cursor?: string): string {
  const out = new URLSearchParams()
  if (req.q) out.set("q", req.q)
  out.set("mode", "keyword")
  for (const [key, value] of filterParams(req)) out.set(key, value)
  if (req.group) out.set("groupBy", "document")
  out.set("limit", String(PAGE_SIZE))
  if (cursor) out.set("cursor", cursor)
  return `/v1/search?${out.toString()}`
}

export function browseUrl(req: SearchRequest, cursor?: string): string {
  if (req.group) return keywordUrl(req, cursor)
  const out = new URLSearchParams()
  for (const [key, value] of filterParams(req)) out.set(key, value)
  out.set("limit", String(PAGE_SIZE))
  if (cursor) out.set("cursor", cursor)
  return `/v1/items?${out.toString()}`
}

export function postBody(req: SearchRequest, overrides: PostOverrides, cursor?: string): Record<string, unknown> {
  const filters: Record<string, string | boolean> = {}
  if (req.includeUndated) filters.includeUndated = true
  const mapped: [string, string | undefined][] = [
    ["kind", req.kind],
    ["publisherId", req.publisher],
    ["seriesId", req.series],
    ["documentId", req.doc],
    ["editionFrom", req.from],
    ["editionTo", editionEnd(req)],
    ["collectionId", req.collection],
  ]
  for (const [key, value] of mapped) {
    if (value !== undefined) filters[key] = value
  }
  return {
    ...(req.q ? { q: req.q } : {}),
    mode: overrides.mode ?? "hybrid",
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
    ...(req.group ? { groupBy: "document" } : {}),
    ...(overrides.similarTo ? { similarTo: overrides.similarTo } : {}),
    limit: PAGE_SIZE,
    ...(cursor ? { cursor } : {}),
  }
}

export const EMPTY_FACETS: Facets = { kinds: { chart: 0, table: 0 }, documents: [], publishers: [], series: [], editions: [] }

export function normalizeMeta(meta: SearchPayload["meta"]): SearchMeta {
  return {
    degraded: meta.degraded ?? false,
    degradedReason: meta.degradedReason ?? null,
    total: meta.total ?? null,
    depthLimited: meta.depthLimited ?? false,
    coverage: meta.coverage ?? null,
    abstained: meta.abstained ?? false,
  }
}
