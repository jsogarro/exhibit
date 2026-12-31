import { describe, expect, it } from "vitest"

import type { IndexDoc } from "../../../core/application/ports/search-index"
import {
  appendPercentTokens,
  augmentDocPercentFields,
  extractPercentVariants,
  hasPercentCue,
} from "../../../core/domain/search/percent-tokens"

function makeBaseDoc(overrides: Partial<IndexDoc> = {}): IndexDoc {
  return {
    docId: "itv_01J00000000000000000000001",
    workspaceId: "ws_01J00000000000000000000001",
    corpusId: "cor_01J00000000000000000000001",
    documentId: "doc_01J00000000000000000000001",
    documentVersionId: "dv_01J00000000000000000000001",
    itemId: "itm_01J00000000000000000000001",
    kind: "table",
    title: "Synthetic Table",
    text: "Synthetic Table",
    ...overrides,
  }
}

describe("core/domain/search/percent-tokens", () => {
  it("detects percent cues from headers, axis labels, title, caption, and pageContext without false-firing on isolated percent figures", () => {
    expect(hasPercentCue({ headers: "Region 2024 Percent" })).toBe(true)
    expect(hasPercentCue({ headers: "Region 2024 %" })).toBe(true)
    expect(hasPercentCue({ axisLabels: "Annual rate (%)" })).toBe(true)
    expect(hasPercentCue({ axisLabels: "YoY %" })).toBe(true)
    expect(hasPercentCue({ title: "Real Output (Percent change from previous year)" })).toBe(true)
    expect(hasPercentCue({ title: "Inflation Rate (per cent)" })).toBe(true)
    expect(hasPercentCue({ caption: "Values expressed in %" })).toBe(true)
    expect(hasPercentCue({ pageContext: "Table 2 Growth (Percent)\nAlpha 2.6 -1.0" })).toBe(true)

    // Isolated figure with '%' in a dollar table must NOT trigger table-wide percent expansion
    expect(
      hasPercentCue({
        title: "Consolidated Earnings $49.6bn and Return 21%",
        caption: "Amounts in millions of dollars",
        headers: "Line Item 2023 2022",
        pageContext: "Revenue 52,375 Net income 12,400 Ratio 21%",
      }),
    ).toBe(false)
  })

  it("appends N% variants for bare signed and decimal numbers while keeping original tokens and skipping years, currency, and suffixed tokens", () => {
    const sample =
      "Region 2018 2019f 2020e Alpha 2.6 -1.0 −4.5 32.6 12 $66.0 153,595 13.37% 1.2bn Q1"
    const variants = extractPercentVariants(sample)
    expect(variants).toEqual(["2.6%", "-1.0%", "-4.5%", "32.6%", "12%"])

    const augmented = appendPercentTokens("Alpha 2.6 -1.0 2.6")
    expect(augmented).toBe("Alpha 2.6 -1.0 2.6 2.6% -1.0%")
  })

  it("augments cells, pageContext, and text on IndexDoc only when a percent cue is present", () => {
    const percentDoc = makeBaseDoc({
      title: "Output Growth (Percent change)",
      headers: "Region 2024",
      cells: "North 2.6 South -1.0",
      pageContext: "Output Growth (Percent change) North 2.6 South -1.0",
      text: "Output Growth (Percent change) North 2.6",
    })
    const augmented = augmentDocPercentFields(percentDoc)
    expect(augmented.cells).toContain("2.6")
    expect(augmented.cells).toContain("2.6%")
    expect(augmented.cells).toContain("-1.0%")
    expect(augmented.pageContext).toContain("2.6%")
    expect(augmented.pageContext).toContain("-1.0%")
    expect(augmented.text).toContain("2.6%")

    const nonPercentDoc = makeBaseDoc({
      title: "Balance Sheet ($ millions)",
      cells: "Cash 45.2 Debt 88.1",
      pageContext: "Balance Sheet Cash 45.2 Debt 88.1",
      text: "Balance Sheet Cash 45.2",
    })
    const untouched = augmentDocPercentFields(nonPercentDoc)
    expect(untouched).toEqual(nonPercentDoc)
  })
})
