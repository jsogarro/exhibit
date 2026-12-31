import { describe, expect, it } from "vitest"

import { decodeCursor, encodeCursor, InvalidCursorError } from "../../../core/domain/search/cursor"
import { buildFtsFallbackQueries, ftsQuery } from "../../../core/domain/search/fts-query"
import { normalizeQuery } from "../../../core/domain/search/normalize"
import { BM25_WEIGHT, fuse, groupBySource, IMAGE_WEIGHT, RRF_K } from "../../../core/domain/search/rrf"

describe("core/domain/search/rrf (ported from legacy tests/search.spec.ts)", () => {
  it("ranks an id appearing first in two lists ahead of one first in only one list, keeps single-list ids, and preserves first-seen order on ties", () => {
    const fused = fuse([
      ["a", "b", "c"],
      ["b", "d", "a"],
    ])
    expect(fused[0]).toBe("b")
    expect(fused).toContain("c")
    expect(fused).toContain("d")

    // Tie order preserves first-seen order
    const tied = fuse([["x", "y"], ["y", "x"]])
    expect(tied).toEqual(["x", "y"])

    // Duplicates within one list are ignored
    const dedup = fuse([["a", "a", "b"]])
    expect(dedup).toEqual(["a", "b"])
  })

  it("applies weights accurately and treats weight 0 identically to omitting that list", () => {
    const lists = [
      ["a", "b"],
      ["b", "a"],
      ["c", "a"],
    ]
    const weighted = fuse(lists, RRF_K, [1, 2, 0])
    const omitted = fuse(lists.slice(0, 2), RRF_K, [1, 2])
    expect(weighted).toEqual(omitted)
    expect(weighted[0]).toBe("b")
    expect(IMAGE_WEIGHT).toBe(0)
    expect(BM25_WEIGHT).toBe(1)
  })

  it("groups rows in first-seen key order while preserving row order within each group", () => {
    const rows = [
      { id: 1, sourceKey: "b.pdf" },
      { id: 2, sourceKey: "a.pdf" },
      { id: 3, sourceKey: "b.pdf" },
      { id: 4, sourceKey: "c.pdf" },
      { id: 5, sourceKey: "a.pdf" },
    ]
    const grouped = groupBySource(rows)
    expect(grouped.map((g) => g.sourceKey)).toEqual(["b.pdf", "a.pdf", "c.pdf"])
    expect(grouped[0].rows.map((r) => r.id)).toEqual([1, 3])
    expect(grouped[1].rows.map((r) => r.id)).toEqual([2, 5])
    expect(grouped[2].rows.map((r) => r.id)).toEqual([4])
  })
})

describe("core/domain/search/fts-query", () => {
  it.each([
    ["revenue growth", "AND", '"revenue" AND "growth"'],
    ["revenue growth", "OR", '"revenue" OR "growth"'],
    ['"quoted" term', "AND", '"quoted" AND "term"'],
    ["7.3% (1,629)", "AND", '"7.3%" AND "(1,629)"'],
    ["hello\u0000world\u001Ftest", "OR", '"hello" OR "world" OR "test"'],
    ["   ---   ", "AND", null],
    ["", "OR", null],
  ] as const)("converts %j (%s) -> %j", (input, op, expected) => {
    expect(ftsQuery(input, op)).toBe(expected)
  })

  it("builds primary AND and fallback OR queries for multi-term inputs", () => {
    const multi = buildFtsFallbackQueries("bank capital ratio")
    expect(multi.primary).toBe('"bank" AND "capital" AND "ratio"')
    expect(multi.fallback).toBe('"bank" OR "capital" OR "ratio"')
    expect(multi.tokenCount).toBe(3)

    const single = buildFtsFallbackQueries("inflation")
    expect(single.primary).toBe('"inflation"')
    expect(single.fallback).toBeNull()
    expect(single.tokenCount).toBe(1)
  })
})

describe("core/domain/search/normalize", () => {
  it("extracts numbers, units, years, and expands aliases", () => {
    const res = normalizeQuery("FSR 2025 tier 1 capital 12.5% $3.2bn", {
      fsr: "Financial Stability Report",
    })
    expect(res.expanded).toContain("Financial Stability Report")
    expect(res.years).toContain("2025")
    expect(res.numbers).toEqual(expect.arrayContaining(["12.5%", "$3.2bn"]))
    expect(res.units).toEqual(expect.arrayContaining(["%", "bn"]))
    expect(res.appliedAliases).toEqual([{ alias: "fsr", expansion: "Financial Stability Report" }])
    expect(res.isParaphraseShaped).toBe(false)

    const paraphrase = normalizeQuery("how did household borrowing evolve over recent cycles")
    expect(paraphrase.isParaphraseShaped).toBe(true)
  })
})

describe("core/domain/search/cursor", () => {
  const signer = {
    sign: (p: string) => `sig_${String(p.length)}_${p.slice(0, 6)}`,
    verify: (p: string, s: string) => s === `sig_${String(p.length)}_${p.slice(0, 6)}`,
  }

  it("round-trips signed cursors and rejects tampered or malformed tokens", () => {
    const token = encodeCursor({ v: 1, lastId: "itv_01J00000000000000000000001" }, signer)
    const decoded = decodeCursor(token, signer)
    expect(decoded).toEqual({ v: 1, lastId: "itv_01J00000000000000000000001" })

    expect(() => decodeCursor(`${token}x`, signer)).toThrow(InvalidCursorError)
    expect(() => decodeCursor("not-a-valid-cursor", signer)).toThrow(InvalidCursorError)
  })
})
