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

function setup(options: { readonly ignoreAbort?: boolean; readonly allowHybrid?: boolean } = {}) {
  const fake = createFakeFetch({ ignoreAbort: options.ignoreAbort })
  const controller = createSearchController({
    client: createApiClient({ fetchImpl: fake.fetchImpl }),
    allowHybrid: options.allowHybrid,
  })
  return { ...fake, controller }
}

const settle = () => vi.advanceTimersByTimeAsync(0)

describe("search-controller staleness (MVP keyword-only default)", () => {
  it("search-controller: a canceled request for a previous visit to the same query stays stale", async () => {
    const { controller, calls } = setup({ ignoreAbort: true })
    controller.enter({ q: "household" })
    controller.enter({ q: "mortgage" })
    controller.enter({ q: "household" })
    calls[2].respond(searchBody([hit(3)]))
    await settle()
    calls[0].respond(searchBody([hit(1)]))
    await settle()
    expect(controller.getState().data?.hits.map((h) => h.itemId)).toEqual(["itm_3"])
    controller.dispose()
  })

  it("search-controller: more hits from the same document extend its strip in edition order", async () => {
    const { controller, calls } = setup()
    const first = hit(1)
    const second = hit(2)
    const group = { documentId: "doc_1", editionPeriod: "2025-01" }
    controller.enter({ q: "household", group: "report" })
    calls[0].respond(searchBody([first], { groups: [{ ...group, hits: [first] }], page: { nextCursor: "next", hasMore: true } }))
    await settle()
    controller.more()
    calls[1].respond(searchBody([second], { groups: [{ ...group, hits: [second] }] }))
    await settle()
    expect(controller.getState().data?.groups).toEqual([{ ...group, hits: [first, second] }])
    controller.dispose()
  })

  it("search-controller: a response for an earlier query never overwrites newer results", async () => {
    const { controller, calls } = setup()
    controller.typing({ q: "debt" })
    await vi.advanceTimersByTimeAsync(30)
    controller.typing({ q: "debts" })
    await vi.advanceTimersByTimeAsync(30)
    const [older, newer] = calls
    newer.respond(searchBody([hit(2)]))
    await settle()
    older.respond(searchBody([hit(1)]))
    await settle()
    expect(controller.getState().data?.hits.map((h) => h.itemId)).toEqual(["itm_2"])
    controller.dispose()
  })

  it("search-controller: invalid_cursor restarts from the first keyword page without an error or POST call", async () => {
    const { controller, calls } = setup()
    controller.enter({ q: "debt" })
    calls[0].respond(searchBody([hit(1)], { page: { nextCursor: "c1", hasMore: true } }))
    await settle()
    controller.more()
    calls[1].respond({ type: "about:blank", title: "x", status: 400, code: "invalid_cursor", requestId: "r" }, 400)
    await settle()
    expect(calls[2].method).toBe("GET")
    expect(calls[2].url.pathname).toBe("/v1/search")
    expect(calls[2].url.searchParams.get("mode")).toBe("keyword")
    expect(calls[2].url.searchParams.has("cursor")).toBe(false)
    calls[2].respond(searchBody([hit(1), hit(2)]))
    await settle()
    expect(controller.getState().problem).toBeNull()
    expect(controller.getState().data?.hits).toHaveLength(2)
    controller.dispose()
  })
})

describe("search-controller staleness (non-MVP hybrid mode)", () => {
  it("search-controller: a keyword response that arrives after the hybrid response for the same query is dropped", async () => {
    const { controller, calls } = setup({ ignoreAbort: true, allowHybrid: true })
    const req = { q: "household debt" }
    controller.typing(req)
    await vi.advanceTimersByTimeAsync(30)
    controller.enter(req)
    const [keyword, hybrid] = calls
    hybrid.respond(searchBody([hit(1), hit(2)], { meta: { ...searchBody([]).meta, mode: "hybrid" } }))
    await settle()
    expect(controller.getState().source).toBe("hybrid")
    expect(controller.getState().data?.hits).toHaveLength(2)

    keyword.respond(searchBody([hit(9)]))
    await settle()
    expect(controller.getState().source).toBe("hybrid")
    expect(controller.getState().data?.hits.map((h) => h.itemId)).toEqual(["itm_1", "itm_2"])
    controller.dispose()
  })

  it("search-controller: while focus is in the results a hybrid response is held until the swap is applied", async () => {
    const { controller, calls } = setup({ allowHybrid: true })
    controller.typing({ q: "debt" })
    await vi.advanceTimersByTimeAsync(30)
    calls[0].respond(searchBody([hit(1)]))
    await settle()

    controller.setSwapHeld(true)
    controller.enter({ q: "debt" })
    calls[1].respond(searchBody([hit(2), hit(1)], { meta: { ...searchBody([]).meta, mode: "hybrid" } }))
    await settle()
    expect(controller.getState().swapReady).toBe(true)
    expect(controller.getState().data?.hits.map((h) => h.itemId)).toEqual(["itm_1"])

    controller.applyPendingSwap()
    expect(controller.getState().swapReady).toBe(false)
    expect(controller.getState().data?.hits.map((h) => h.itemId)).toEqual(["itm_2", "itm_1"])
    controller.dispose()
  })
})
