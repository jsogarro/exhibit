import { describe, expect, it } from "vitest"

import { buildSearchString, hasResultsParams, parseUrlParams } from "../../../../ui/url/params"

const parse = (qs: string) => parseUrlParams(new URLSearchParams(qs))

describe("params", () => {
  it("params: unknown keys and invalid values are dropped, never sent", () => {
    expect(parse("q=debt&kind=chartz&from=2025-13&to=2025-00&view=cards&group=series&mode=hybrid&x=1")).toEqual({
      q: "debt",
    })
    expect(parse("kind=chart&from=2025-11&to=2026-02&view=list&group=report&mode=keyword&publisher=pub_1&series=pser_2&doc=doc_3&collection=col_4")).toEqual({
      kind: "chart",
      from: "2025-11",
      to: "2026-02",
      view: "list",
      group: "report",
      mode: "keyword",
      publisher: "pub_1",
      series: "pser_2",
      doc: "doc_3",
      collection: "col_4",
    })
    expect(parse("item=itm_1&v=redraw&tab=history&ed=itm_2&ask=ask_1&version=itv_123&v=bad")).toEqual({
      item: "itm_1",
      v: "redraw",
      tab: "history",
      ed: "itm_2",
      ask: "ask_1",
      version: "itv_123",
    })
    expect(parse("item=%3Cscript%3E&publisher=a%20b&version=bad%20ver&q=")).toEqual({})
    expect(parse(`q=${"x".repeat(301)}`)).toEqual({})
  })

  it("params: buildSearchString writes only known keys in a stable order and round-trips", () => {
    const params = parse("view=list&q=household%20debt&kind=table&from=2024-01&to=2024-12")
    const qs = buildSearchString(params)
    expect(qs).toBe("q=household+debt&kind=table&from=2024-01&to=2024-12&view=list")
    expect(parse(qs)).toEqual(params)
    expect(buildSearchString({})).toBe("")
    const typedYear = "from=2024-01&to=2024-12&includeUndated=true"
    expect(buildSearchString(parse(typedYear))).toBe(typedYear)
    const versioned = "item=itm_1&v=page&version=itv_9"
    expect(buildSearchString(parse(versioned))).toBe(versioned)
  })

  it("params: a filter or a query selects the Results surface", () => {
    expect(hasResultsParams(parse(""))).toBe(false)
    expect(hasResultsParams(parse("view=list"))).toBe(false)
    expect(hasResultsParams(parse("item=itm_1&version=itv_1"))).toBe(false)
    expect(hasResultsParams(parse("q=debt"))).toBe(true)
    expect(hasResultsParams(parse("kind=table"))).toBe(true)
    expect(hasResultsParams(parse("group=report"))).toBe(true)
    expect(hasResultsParams(parse("from=2024-01"))).toBe(true)
  })
})
