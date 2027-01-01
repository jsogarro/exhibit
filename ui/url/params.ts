// Hand-written parser over the generated OpenAPI types (no runtime import from http/). Unknown keys and
// invalid values are dropped on read, so an invalid value is never sent (a 400 invalid_parameter would be a UI bug).

export const KIND_VALUES = ["chart", "table"] as const
export const MODE_VALUES = ["keyword"] as const
export const VIEW_VALUES = ["grid", "list"] as const
export const LIGHTBOX_VIEW_VALUES = ["crop", "redraw", "page"] as const
export const TAB_VALUES = ["details", "history", "comments"] as const

export interface UrlParams {
  readonly q?: string
  readonly kind?: (typeof KIND_VALUES)[number]
  readonly publisher?: string
  readonly series?: string
  readonly doc?: string
  readonly from?: string
  readonly to?: string
  readonly includeUndated?: "true"
  readonly collection?: string
  readonly view?: (typeof VIEW_VALUES)[number]
  readonly group?: "report"
  readonly mode?: (typeof MODE_VALUES)[number]
  readonly ask?: string
  readonly item?: string
  readonly v?: (typeof LIGHTBOX_VIEW_VALUES)[number]
  readonly tab?: (typeof TAB_VALUES)[number]
  readonly ed?: string
  readonly version?: string
}

// Which URL key goes where. `search` maps a URL key to its GET /v1/search parameter (the POST body uses the same
// names, except publisher/series which become filters.publisherId/seriesId); `local` keys are never sent.
export const PARAM_PARTITION = {
  search: {
    q: "q",
    kind: "kind",
    publisher: "publisher",
    series: "series",
    doc: "documentId",
    from: "editionFrom",
    to: "editionTo",
    includeUndated: "includeUndated",
    collection: "collectionId",
    group: "groupBy",
    mode: "mode",
  },
  postOnly: ["similarTo"],
  local: ["view", "item", "v", "tab", "ed", "ask", "version"],
  enums: { kind: KIND_VALUES, mode: ["keyword", "hybrid", "semantic"], groupBy: "document" },
} as const

const QUERY_MAX = 300
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/
const EDITION_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/

function oneOf<T extends string>(allowed: readonly T[], value: string | null): T | undefined {
  return allowed.find((candidate) => candidate === value)
}

function id(value: string | null): string | undefined {
  return value !== null && ID_PATTERN.test(value) ? value : undefined
}

function edition(value: string | null): string | undefined {
  return value !== null && EDITION_PATTERN.test(value) ? value : undefined
}

function queryText(value: string | null): string | undefined {
  return value !== null && value.length > 0 && value.length <= QUERY_MAX ? value : undefined
}

function compact(entries: Readonly<Record<keyof UrlParams, string | undefined>>): UrlParams {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

export function parseUrlParams(search: URLSearchParams): UrlParams {
  return compact({
    q: queryText(search.get("q")),
    kind: oneOf(KIND_VALUES, search.get("kind")),
    publisher: id(search.get("publisher")),
    series: id(search.get("series")),
    doc: id(search.get("doc")),
    from: edition(search.get("from")),
    to: edition(search.get("to")),
    includeUndated: oneOf(["true"], search.get("includeUndated")),
    collection: id(search.get("collection")),
    view: oneOf(VIEW_VALUES, search.get("view")),
    group: oneOf(["report"], search.get("group")),
    mode: oneOf(MODE_VALUES, search.get("mode")),
    ask: id(search.get("ask")),
    item: id(search.get("item")),
    v: oneOf(LIGHTBOX_VIEW_VALUES, search.get("v")),
    tab: oneOf(TAB_VALUES, search.get("tab")),
    ed: id(search.get("ed")),
    version: id(search.get("version")),
  })
}

const WRITE_ORDER: readonly (keyof UrlParams)[] = [
  "q", "kind", "publisher", "series", "doc", "from", "to", "includeUndated", "collection", "group", "mode", "view", "ask", "item", "v", "tab", "ed", "version",
]

export function buildSearchString(params: UrlParams): string {
  const out = new URLSearchParams()
  for (const key of WRITE_ORDER) {
    const value = params[key]
    if (value !== undefined) out.set(key, value)
  }
  return out.toString()
}

// Home renders only when there is neither a query nor a filter; view, item and the other local keys do not count.
export function hasResultsParams(params: UrlParams): boolean {
  return (
    params.q !== undefined ||
    params.kind !== undefined ||
    params.publisher !== undefined ||
    params.series !== undefined ||
    params.doc !== undefined ||
    params.from !== undefined ||
    params.to !== undefined ||
    params.collection !== undefined ||
    params.group !== undefined
  )
}
