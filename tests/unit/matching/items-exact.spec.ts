import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import type { Id } from "../../../core/domain/ids"
import {
  itemIdentityKey,
  matchItemsExact,
  normalizeTitleFingerprint,
  type IncomingItemCandidate,
  type PreviousItemRef,
} from "../../../core/domain/matching/items"

function shuffleDeterministic<T>(items: readonly T[], seed: number): T[] {
  const arr = [...items]
  let state = seed >>> 0
  for (let i = arr.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const j = state % (i + 1)
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

function makeItemAllocator() {
  let seq = 0
  return (): Id<"itm"> => {
    seq += 1
    return `itm_01ARZ3NDEKTSV4RRFFQ69NEW${String(seq).padStart(2, "0")}`
  }
}

function summarizeMatches(
  res: ReturnType<typeof matchItemsExact>,
  inc: readonly IncomingItemCandidate[],
) {
  return {
    byPos: res.assignments
      .map((a) => {
        const item = inc[a.candidateIndex]
        return [`${String(item.pageNo)}:${String(item.ordinal)}`, a.itemId, a.matched] as const
      })
      .toSorted((a, b) => a[0].localeCompare(b[0])),
    retired: [...res.retiredItemIds].toSorted(),
  }
}

describe("matching/items-exact", () => {
  it("AC-11@M3: the exact-identity matcher is one-to-one and deterministic", () => {
    expect(normalizeTitleFingerprint("  Quarterly Revenue — Growth (2024)! ")).toBe(
      "quarterly revenue growth 2024",
    )

    const prev: PreviousItemRef[] = [
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FA1",
        kind: "chart",
        title: "Quarterly Revenue Growth",
        summary: "Up 4.2%",
        keyFigures: ["4.2%"],
        pageNo: 1,
        ordinal: 0,
      },
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FA2",
        kind: "table",
        title: "Regional Operating Metrics",
        summary: "North America 1,234",
        keyFigures: ["1,234"],
        pageNo: 2,
        ordinal: 0,
      },
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FA3",
        kind: "chart",
        title: "Duplicate Key Chart",
        summary: "Identical data",
        keyFigures: ["10%"],
        pageNo: 3,
        ordinal: 0,
      },
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FA4",
        kind: "chart",
        title: "Removed Legacy Chart",
        summary: "No longer present",
        keyFigures: ["99%"],
        pageNo: 4,
        ordinal: 0,
      },
    ]

    const incoming: IncomingItemCandidate[] = [
      // Unchanged item moved to page 2 -> must reuse FA1
      {
        kind: "chart",
        title: "  Quarterly   Revenue Growth! ",
        summary: "Up 4.2%",
        keyFigures: ["4.2%"],
        pageNo: 2,
        ordinal: 0,
      },
      // Two incoming items share the exact key of FA3 -> strictly one-to-one: one reuses FA3, one gets a new id
      {
        kind: "chart",
        title: "Duplicate Key Chart",
        summary: "Identical data",
        keyFigures: ["10%"],
        pageNo: 3,
        ordinal: 0,
      },
      {
        kind: "chart",
        title: "Duplicate Key Chart",
        summary: "Identical data",
        keyFigures: ["10%"],
        pageNo: 3,
        ordinal: 1,
      },
      // Brand new item -> gets new id
      {
        kind: "table",
        title: "New Capital Ratios",
        summary: "CET1 13.5%",
        keyFigures: ["13.5%"],
        pageNo: 5,
        ordinal: 0,
      },
    ]

    const base = matchItemsExact({
      previous: prev,
      incoming,
      hasher: nodeHasher,
      allocateItemId: makeItemAllocator(),
    })

    // Equal keys match one-to-one
    expect(base.assignments).toHaveLength(4)
    expect(base.assignments[0].itemId).toBe(prev[0].itemId)
    expect(base.assignments[0].matched).toBe(true)
    expect(base.assignments[1].itemId).toBe(prev[2].itemId)
    expect(base.assignments[1].matched).toBe(true)
    expect(base.assignments[2].matched).toBe(false)
    expect(base.assignments[2].itemId).not.toBe(prev[2].itemId)
    expect(base.assignments[3].matched).toBe(false)

    // All assigned itemIds are unique (strictly one-to-one)
    expect(new Set(base.assignments.map((a) => a.itemId)).size).toBe(4)

    // Unmatched old items are retired (FA2 and FA4)
    expect(base.retiredItemIds).toEqual([prev[1].itemId, prev[3].itemId])

    // Keys differ when kind or canonical data differs
    expect(itemIdentityKey(incoming[0], nodeHasher)).not.toBe(
      itemIdentityKey({ ...incoming[0], kind: "table" }, nodeHasher),
    )

    const expected = summarizeMatches(base, incoming)
    for (let seed = 1; seed <= 100; seed += 1) {
      const shuffledPrev = shuffleDeterministic(prev, seed)
      const shuffledInc = shuffleDeterministic(incoming, seed * 31)
      const run = matchItemsExact({
        previous: shuffledPrev,
        incoming: shuffledInc,
        hasher: nodeHasher,
        allocateItemId: makeItemAllocator(),
      })
      expect(summarizeMatches(run, shuffledInc)).toEqual(expected)
    }
  })

  it("AC-82: matches reordered multi-panel charts deterministically even when panels share titles", () => {
    const prev: PreviousItemRef[] = [
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69PAN1",
        kind: "chart",
        title: "Headline inflation",
        parentFigureTitle: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
        panelLabel: "A",
        summary: "Headline inflation dynamics",
        keyFigures: ["4.2%"],
        pageNo: 9,
        ordinal: 0,
      },
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69PAN2",
        kind: "chart",
        title: "Core inflation",
        parentFigureTitle: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
        panelLabel: "B",
        summary: "Core inflation dynamics",
        keyFigures: ["3.1%"],
        pageNo: 9,
        ordinal: 1,
      },
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69PAN3",
        kind: "chart",
        title: "Headline inflation",
        parentFigureTitle: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
        panelLabel: "C",
        summary: "Headline inflation dynamics",
        keyFigures: ["4.2%"],
        pageNo: 9,
        ordinal: 2,
      },
      {
        itemId: "itm_01ARZ3NDEKTSV4RRFFQ69PAN4",
        kind: "chart",
        title: "Headline inflation",
        parentFigureTitle: "FIGURE B4.1.5 Inflation in 2022-24",
        panelLabel: "A",
        summary: "Headline inflation dynamics",
        keyFigures: ["4.2%"],
        pageNo: 9,
        ordinal: 3,
      },
    ]

    // Reorder panels on re-extraction: Panel C (same title/summary/figures as Panel A!), Panel A of Fig 5, Panel B, Panel A of Fig 4
    const incoming: IncomingItemCandidate[] = [
      {
        kind: "chart",
        title: "Headline inflation",
        parentFigureTitle: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
        panelLabel: "C",
        summary: "Headline inflation dynamics",
        keyFigures: ["4.2%"],
        pageNo: 9,
        ordinal: 0,
      },
      {
        kind: "chart",
        title: "Headline inflation",
        parentFigureTitle: "FIGURE B4.1.5 Inflation in 2022-24",
        panelLabel: "A",
        summary: "Headline inflation dynamics",
        keyFigures: ["4.2%"],
        pageNo: 9,
        ordinal: 1,
      },
      {
        kind: "chart",
        title: "Core inflation",
        parentFigureTitle: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
        panelLabel: "B",
        summary: "Core inflation dynamics",
        keyFigures: ["3.1%"],
        pageNo: 9,
        ordinal: 2,
      },
      {
        kind: "chart",
        title: "Headline inflation",
        parentFigureTitle: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
        panelLabel: "A",
        summary: "Headline inflation dynamics",
        keyFigures: ["4.2%"],
        pageNo: 9,
        ordinal: 3,
      },
    ]

    const res = matchItemsExact({
      previous: prev,
      incoming,
      hasher: nodeHasher,
      allocateItemId: makeItemAllocator(),
    })

    expect(res.retiredItemIds).toEqual([])
    expect(res.assignments.map((a) => [a.itemId, a.matched])).toEqual([
      [prev[2].itemId, true],
      [prev[3].itemId, true],
      [prev[1].itemId, true],
      [prev[0].itemId, true],
    ])

    const expected = summarizeMatches(res, incoming)
    for (let seed = 1; seed <= 50; seed += 1) {
      const shuffledPrev = shuffleDeterministic(prev, seed)
      const shuffledInc = shuffleDeterministic(incoming, seed * 17)
      const run = matchItemsExact({
        previous: shuffledPrev,
        incoming: shuffledInc,
        hasher: nodeHasher,
        allocateItemId: makeItemAllocator(),
      })
      expect(summarizeMatches(run, shuffledInc)).toEqual(expected)
    }
  })
})
