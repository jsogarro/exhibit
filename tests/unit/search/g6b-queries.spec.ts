import { describe, expect, it } from "vitest"

import { generateG6bQueries, type KeyFigureRecord } from "../../../bench/vector/g6b-queries"

describe("G6b number-query generator", () => {
  it("AC-96: the G6b generator makes one number query per ingested key figure, deterministic by seed", () => {
    const figures: readonly KeyFigureRecord[] = [
      {
        itemVersionId: "itv_01J00000000000000000000001",
        documentId: "doc_01J00000000000000000000001",
        title: "Bank Tier 1 Capital Ratio",
        valueText: "12.4%",
      },
      {
        itemVersionId: "itv_01J00000000000000000000002",
        documentId: "doc_01J00000000000000000000001",
        title: "Consolidated Operating Revenue",
        valueText: "$1,629m",
      },
      {
        itemVersionId: "itv_01J00000000000000000000003",
        documentId: "doc_01J00000000000000000000002",
        title: "Restructuring Charge",
        valueText: "(15.0)",
      },
    ]

    const run1 = generateG6bQueries(figures, 42)
    const run2 = generateG6bQueries(figures, 42)
    expect(run1).toHaveLength(3)
    expect(run1).toEqual(run2)
    expect(new Set(run1.map((q) => q.expectedItemVersionId))).toEqual(
      new Set(figures.map((f) => f.itemVersionId)),
    )
    expect(run1.every((q) => q.query.includes(q.figureText))).toBe(true)

    const diffSeed = generateG6bQueries(figures, 99)
    expect(diffSeed).toHaveLength(3)
    expect(new Set(diffSeed.map((q) => q.expectedItemVersionId))).toEqual(
      new Set(figures.map((f) => f.itemVersionId)),
    )
  })
})
