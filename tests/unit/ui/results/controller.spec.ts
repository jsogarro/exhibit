import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { createSearchController } from "../../../../ui/results/search-controller"
import { createFakeFetch, hit, searchBody } from "./fake-fetch"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function setup(options: { readonly allowHybrid?: boolean } = {}) {
  const fake = createFakeFetch()
  const controller = createSearchController({
    client: createApiClient({ fetchImpl: fake.fetchImpl }),
    allowHybrid: options.allowHybrid,
  })
  return { ...fake, controller }
}

function makePaginatedHits(count: number) {
  return Array.from({ length: count }, (_, i) => hit(i + 1))
}

describe("search-controller requests (MVP keyword-only default)", () => {
  it("search-controller: typing, Enter, retry and paging stay keyword-only GET /v1/search with zero automatic hybrid POST calls", async () => {
    const { controller, calls } = setup()
    const page1 = makePaginatedHits(24)
    const page2 = makePaginatedHits(30).slice(24)

    // 1. Typing sends debounced keyword GET, aborts prior keystroke, and never triggers hybrid POST after 300 ms pause
    controller.typing({ q: "ho" })
    await vi.advanceTimersByTimeAsync(30)
    controller.typing({ q: "household debt" })
    await vi.advanceTimersByTimeAsync(30)

    expect(calls.map((c) => [c.method, c.url.pathname, c.url.searchParams.get("q"), c.url.searchParams.get("mode")])).toEqual([
      ["GET", "/v1/search", "ho", "keyword"],
      ["GET", "/v1/search", "household debt", "keyword"],
    ])
    expect(calls[0].signal?.aborted).toBe(true)
    expect(calls[1].signal?.aborted).toBe(false)
    expect(controller.getState().hybridPending).toBe(false)

    calls[1].respond(searchBody(page1, { page: { nextCursor: "cur_p2", hasMore: true }, meta: { ...searchBody(page1).meta, total: { value: 30, exact: true } } }))
    await vi.advanceTimersByTimeAsync(350)
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0)
    expect(controller.getState().source).toBe("keyword")
    expect(controller.getState().data?.hits).toHaveLength(24)

    // 2. Enter (including question-shaped input and groupBy=document) uses GET /v1/search?mode=keyword
    const req = { q: "What happened to household debt?", kind: "table" as const, publisher: "pub_1", series: "pser_2", doc: "doc_3", from: "2024-01", to: "2024-12", collection: "col_4", group: "report" as const }
    controller.enter(req)
    const enterCall = calls.at(-1)
    expect(enterCall?.method).toBe("GET")
    expect(enterCall?.url.pathname).toBe("/v1/search")
    expect(Object.fromEntries(enterCall?.url.searchParams ?? [])).toEqual({
      q: "What happened to household debt?",
      mode: "keyword",
      kind: "table",
      publisher: "pub_1",
      series: "pser_2",
      documentId: "doc_3",
      editionFrom: "2024-01",
      editionTo: "2024-12",
      collectionId: "col_4",
      groupBy: "document",
      limit: "24",
    })

    // 3. Failure followed by retry() stays GET /v1/search?mode=keyword
    enterCall?.respond({ type: "about:blank", title: "err", status: 500, code: "internal", requestId: "r1" }, 500)
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getState().problem?.code).toBe("internal")

    controller.retry()
    const retryCall = calls.at(-1)
    expect(retryCall?.method).toBe("GET")
    expect(retryCall?.url.pathname).toBe("/v1/search")
    expect(retryCall?.url.searchParams.get("mode")).toBe("keyword")
    retryCall?.respond(searchBody(page1, { page: { nextCursor: "cur_p2", hasMore: true }, meta: { ...searchBody(page1).meta, total: { value: 30, exact: true } } }))
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getState().problem).toBeNull()
    expect(controller.getState().data?.hits).toHaveLength(24)

    // 4. Paginated more() appends page 2 via GET /v1/search?mode=keyword&cursor=cur_p2
    controller.more()
    const page2Call = calls.at(-1)
    expect(page2Call?.method).toBe("GET")
    expect(page2Call?.url.pathname).toBe("/v1/search")
    expect(page2Call?.url.searchParams.get("mode")).toBe("keyword")
    expect(page2Call?.url.searchParams.get("cursor")).toBe("cur_p2")
    page2Call?.respond(searchBody(page2, { page: { nextCursor: null, hasMore: false }, meta: { ...searchBody(page2).meta, total: { value: 30, exact: true } } }))
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getState().data?.hits).toHaveLength(30)
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0)

    controller.dispose()
  })

  it("search-controller: the 300 ms pause reports onSettle once without sending hybrid, and single-character typing runs keyword GET on pause", async () => {
    const fake = createFakeFetch()
    const settled: string[] = []
    const controller = createSearchController({
      client: createApiClient({ fetchImpl: fake.fetchImpl }),
      onSettle: (req) => {
        settled.push(req.q ?? "")
      },
    })

    controller.typing({ q: "h" })
    await vi.advanceTimersByTimeAsync(100)
    expect(fake.calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(settled).toEqual(["h"])
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0].method).toBe("GET")
    expect(fake.calls[0].url.searchParams.get("q")).toBe("h")

    controller.typing({ q: "ho" })
    await vi.advanceTimersByTimeAsync(100)
    controller.typing({ q: "hou" })
    await vi.advanceTimersByTimeAsync(299)
    expect(settled).toEqual(["h"])
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toEqual(["h", "hou"])

    controller.enter({ q: "debt" })
    expect(settled).toEqual(["h", "hou"])
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(0)
    controller.dispose()
  })

  it("search-controller: browse without a query reads GET /v1/items; show more repeats GET /v1/items with cursor", async () => {
    const { controller, calls } = setup()
    controller.browse({ kind: "chart" })
    expect(calls[0].method).toBe("GET")
    expect(calls[0].url.pathname).toBe("/v1/items")
    expect(calls[0].url.searchParams.get("kind")).toBe("chart")
    calls[0].respond(searchBody([hit(1)], { page: { nextCursor: "c1", hasMore: true } }))
    await vi.advanceTimersByTimeAsync(0)
    expect(controller.getState().data?.hits).toHaveLength(1)

    controller.more()
    expect(calls[1].url.pathname).toBe("/v1/items")
    expect(calls[1].url.searchParams.get("cursor")).toBe("c1")
    controller.dispose()
  })
})

describe("search-controller non-MVP hybrid mode (allowHybrid: true)", () => {
  it("keeps a forced keyword search in keyword mode after the pause", async () => {
    const { controller, calls } = setup({ allowHybrid: true })
    controller.typing({ q: "debt" }, { mode: "keyword" })
    await vi.advanceTimersByTimeAsync(300)
    expect(calls.at(-1)?.body).toMatchObject({ mode: "keyword" })
    controller.dispose()
  })

  it("search-controller: keyword goes by GET (incl. groupBy=document); hybrid, semantic and similarTo go by POST /v1/search with the same parameters in the body", async () => {
    const { controller, calls } = setup({ allowHybrid: true })
    const req = { q: "household debt", kind: "table" as const, publisher: "pub_1", series: "pser_2", doc: "doc_3", from: "2024-01", to: "2024-12", collection: "col_4", group: "report" as const }

    controller.typing(req)
    await vi.advanceTimersByTimeAsync(30)
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe("GET")
    expect(calls[0].url.pathname).toBe("/v1/search")

    controller.enter(req)
    expect(calls).toHaveLength(2)
    expect(calls[1].method).toBe("POST")
    expect(calls[1].url.pathname).toBe("/v1/search")
    expect(calls[1].url.search).toBe("")
    expect(calls[1].body).toEqual({
      q: "household debt",
      mode: "hybrid",
      filters: {
        kind: "table",
        publisherId: "pub_1",
        seriesId: "pser_2",
        documentId: "doc_3",
        editionFrom: "2024-01",
        editionTo: "2024-12",
        collectionId: "col_4",
      },
      groupBy: "document",
      limit: 24,
    })

    controller.enter({ q: "debt" }, { mode: "semantic" })
    expect(calls[2].method).toBe("POST")
    expect(calls[2].body).toMatchObject({ q: "debt", mode: "semantic" })

    controller.enter({ q: "" }, { similarTo: "itv_9" })
    expect(calls[3].method).toBe("POST")
    expect(calls[3].body).toMatchObject({ similarTo: "itv_9" })
    controller.dispose()
  })

  it("search-controller: typing sends one keyword GET per keystroke after the first character, aborts the previous, and sends hybrid only on a 300 ms pause", async () => {
    const { controller, calls } = setup({ allowHybrid: true })
    controller.typing({ q: "h" })
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(0)

    controller.typing({ q: "ho" })
    await vi.advanceTimersByTimeAsync(30)
    controller.typing({ q: "hou" })
    await vi.advanceTimersByTimeAsync(30)
    controller.typing({ q: "hous" })
    await vi.advanceTimersByTimeAsync(30)

    expect(calls.map((c) => [c.method, c.url.searchParams.get("q")])).toEqual([
      ["GET", "ho"],
      ["GET", "hou"],
      ["GET", "hous"],
    ])
    expect(calls[0].signal?.aborted).toBe(true)
    expect(calls[1].signal?.aborted).toBe(true)
    expect(calls[2].signal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(270)
    const posts = calls.filter((c) => c.method === "POST")
    expect(posts).toHaveLength(1)
    expect(posts[0].body).toMatchObject({ q: "hous", mode: "hybrid" })
    controller.dispose()
  })
})
