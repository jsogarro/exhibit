import { RESULTS_STRINGS } from "../strings/results"
import type { UrlParams } from "../url/params"
import type { Facets, SearchRequest } from "./api"
import { formatEdition } from "./caption"

export type ChipKey = "kind" | "publisher" | "series" | "doc" | "range" | "collection" | "group" | "mode"

export interface ChipSpec {
  readonly id: ChipKey
  readonly label: string
}

export const FILTER_KEYS = ["kind", "publisher", "series", "doc", "from", "to", "includeUndated", "collection", "group", "mode"] as const

export function toRequest(params: UrlParams): SearchRequest {
  const { q, kind, publisher, series, doc, from, to, includeUndated, collection, group } = params
  return { q, kind, publisher, series, doc, from, to, includeUndated, collection, group }
}

export function hasFilters(params: UrlParams): boolean {
  return FILTER_KEYS.some((key) => key !== "group" && key !== "mode" && params[key] !== undefined)
}

function rangeLabel(from: string | undefined, to: string | undefined): string {
  if (from?.endsWith("-01") && to?.endsWith("-12") && from.slice(0, 4) === to.slice(0, 4)) return from.slice(0, 4)
  const start = from ? formatEdition(from) : null
  const end = to ? formatEdition(to) : null
  if (start && end) return `${start} – ${end}`
  return start ? `From ${start}` : `Until ${end ?? ""}`
}

export function chipSpecs(params: UrlParams, facets: Facets | null): ChipSpec[] {
  const chips: ChipSpec[] = []
  if (params.kind) chips.push({ id: "kind", label: params.kind === "chart" ? RESULTS_STRINGS.chips.charts : RESULTS_STRINGS.chips.tables })
  if (params.publisher) chips.push({ id: "publisher", label: facets?.publishers.find((p) => p.id === params.publisher)?.name ?? RESULTS_STRINGS.facets.publisher })
  if (params.series) chips.push({ id: "series", label: facets?.series.find((s) => s.id === params.series)?.name ?? RESULTS_STRINGS.facets.series })
  if (params.doc) chips.push({ id: "doc", label: facets?.documents.find((d) => d.id === params.doc)?.title ?? RESULTS_STRINGS.facets.report })
  if (params.from || params.to) chips.push({ id: "range", label: rangeLabel(params.from, params.to) })
  if (params.collection) chips.push({ id: "collection", label: RESULTS_STRINGS.chips.collection })
  if (params.group) chips.push({ id: "group", label: RESULTS_STRINGS.chips.groupedByReport })
  if (params.mode) chips.push({ id: "mode", label: RESULTS_STRINGS.chips.keywordsOnly })
  return chips
}

export function withoutChip(params: UrlParams, id: ChipKey): UrlParams {
  const keys: Record<ChipKey, readonly string[]> = {
    kind: ["kind"], publisher: ["publisher"], series: ["series"], doc: ["doc"], range: ["from", "to", "includeUndated"],
    collection: ["collection"], group: ["group"], mode: ["mode"],
  }
  return Object.fromEntries(Object.entries(params).filter(([key]) => !keys[id].includes(key)))
}

export function withoutAllChips(params: UrlParams): UrlParams {
  return Object.fromEntries(Object.entries(params).filter(([key]) => !FILTER_KEYS.some((filter) => filter === key)))
}
