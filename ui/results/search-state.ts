import type { ParsedProblem } from "../api/client"
import { normalizeMeta, type Facets, type PostOverrides, type ResultGroup, type ResultHit, type SearchMeta, type SearchPayload, type SearchRequest } from "./api"

export type ResultSource = "browse" | "keyword" | "hybrid"

export interface ResultData {
  readonly hits: readonly ResultHit[]
  readonly groups: readonly ResultGroup[] | null
  readonly facets: Facets
  readonly meta: SearchMeta
  readonly nextCursor: string | null
}

export interface SearchState {
  readonly key: string | null
  readonly phase: "idle" | "loading" | "ready"
  readonly source: ResultSource | null
  readonly data: ResultData | null
  // True from the first accepted keystroke until the hybrid response lands (R5).
  readonly hybridPending: boolean
  readonly swapReady: boolean
  readonly problem: ParsedProblem | null
  // Bumps when a new result set replaces the old one (not when "Show more" appends).
  readonly resultVersion: number
  readonly added: number
  readonly moreLoading: boolean
}

export interface SearchController {
  readonly onSettled: (listener: (req: SearchRequest) => void) => () => void
  readonly getState: () => SearchState
  readonly subscribe: (listener: () => void) => () => void
  readonly typing: (req: SearchRequest, overrides?: PostOverrides) => void
  readonly enter: (req: SearchRequest, overrides?: PostOverrides) => void
  readonly browse: (req: SearchRequest) => void
  readonly more: () => void
  readonly retry: () => void
  readonly setSwapHeld: (held: boolean) => void
  readonly applyPendingSwap: () => void
  readonly dispose: () => void
}

export const INITIAL_STATE: SearchState = {
  key: null,
  phase: "idle",
  source: null,
  data: null,
  hybridPending: false,
  swapReady: false,
  problem: null,
  resultVersion: 0,
  added: 0,
  moreLoading: false,
}

export function toData(payload: SearchPayload): ResultData {
  return {
    hits: payload.data,
    groups: payload.groups ?? null,
    facets: payload.facets,
    meta: normalizeMeta(payload.meta),
    nextCursor: payload.page.nextCursor,
  }
}

export function appendGroups(previous: readonly ResultGroup[] | null, next: readonly ResultGroup[] | null) {
  if (!previous || !next) return previous
  const groups = new Map(previous.map((group) => [group.documentId, group]))
  for (const group of next) {
    const existing = groups.get(group.documentId)
    groups.set(group.documentId, existing ? { ...group, hits: [...existing.hits, ...group.hits] } : group)
  }
  return [...groups.values()].toSorted((a, b) => (b.editionPeriod ?? "").localeCompare(a.editionPeriod ?? ""))
}
