import type { SearchPayload } from "../../../../ui/results/api"

export interface RecordedCall {
  readonly url: URL
  readonly method: string
  readonly body: Record<string, unknown> | null
  readonly signal: AbortSignal | null | undefined
  readonly respond: (payload: unknown, status?: number) => void
}

export function hit(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    itemId: `itm_${String(n)}`,
    itemVersionId: `itv_${String(n)}`,
    documentId: "doc_1",
    documentVersionId: "dv_1",
    documentTitle: "Financial Stability Report",
    publisherName: "Fed",
    seriesName: "FSR",
    editionLabel: "Nov 2025",
    editionPeriod: "2025-11-01",
    pageNo: n,
    kind: "chart",
    title: `Household debt ${String(n)}`,
    caption: null,
    summary: "s",
    score: 1,
    matchedOn: ["title"],
    strength: "strong",
    indexState: "ready",
    citation: { documentId: "doc_1", documentVersionId: "dv_1", itemVersionId: `itv_${String(n)}`, pageNo: n },
    ...over,
  }
}

export function searchBody(hits: readonly Record<string, unknown>[], over: Record<string, unknown> = {}): SearchPayload {
  return {
    data: hits,
    page: { nextCursor: null, hasMore: false },
    facets: {
      kinds: { chart: hits.length, table: 0 },
      documents: [],
      publishers: [],
      series: [],
      editions: [],
    },
    meta: {
      mode: "keyword",
      degraded: false,
      degradedReason: null,
      total: { value: hits.length, exact: true },
      depthLimited: false,
      coverage: { keywordReady: 1, vectorReady: 1, total: 1 },
      droppedRatio: 0,
      abstained: false,
      requestId: "req_1",
    },
    ...over,
  } as unknown as SearchPayload
}

// A fetch whose responses the test settles by hand, so it can interleave them out of order.
// `ignoreAbort` models a reply that was already on the wire when its request was aborted.
export function createFakeFetch(options: { readonly ignoreAbort?: boolean } = {}): { readonly fetchImpl: typeof fetch; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://local.test")
    const rawBody = typeof init?.body === "string" ? init.body : null
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal
      const call: RecordedCall = {
        url,
        method: init?.method ?? "GET",
        body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null,
        signal,
        respond: (payload, status = 200) => {
          resolve(new Response(JSON.stringify(payload), { status, headers: { "Content-Type": status === 200 ? "application/json" : "application/problem+json" } }))
        },
      }
      if (!options.ignoreAbort) {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"))
        })
      }
      calls.push(call)
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}
