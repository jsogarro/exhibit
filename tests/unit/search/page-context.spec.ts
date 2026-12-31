import { describe, expect, it } from "vitest"

import {
  extractItemPageContext,
  PAGE_CONTEXT_MAX_CHARS,
} from "../../../core/domain/search/page-context"

function padColumns(left: string, right: string): string {
  return left.padEnd(64, " ") + right
}

describe("extractItemPageContext", () => {
  it("separates vertically stacked items on one page instead of sharing the whole page blob", () => {
    const lines = [
      "Header Alpha Report",
      "Lead paragraph for top table",
      "TopTable Revenue 11,111 million",
      "TopTable Margin 12.5%",
      ...Array.from({ length: 12 }, (_, i) => `Middle commentary line ${String(i + 1)}`),
      "Lead paragraph for bottom chart",
      "BottomChart Liquidity 99,888 billion",
      "BottomChart Ratio 44.2%",
      "Footer note end of page",
    ]
    const pageText = lines.join("\n")

    const topCtx = extractItemPageContext(pageText, { x: 0.08, y: 0.1, w: 0.84, h: 0.12 })
    const bottomCtx = extractItemPageContext(pageText, { x: 0.08, y: 0.78, w: 0.84, h: 0.14 })

    expect(topCtx).toContain("TopTable Revenue 11,111 million")
    expect(topCtx).not.toContain("BottomChart Liquidity 99,888")
    expect(bottomCtx).toContain("BottomChart Liquidity 99,888 billion")
    expect(bottomCtx).not.toContain("TopTable Revenue 11,111")
    expect(topCtx).not.toBe(bottomCtx)
  })

  it("separates side-by-side two-column items without splitting tokens mid-word", () => {
    const lines = [
      "QUARTERLY FINANCIAL SUPPLEMENT",
      "",
      padColumns("Left table presents Alpha leverage.", "Right table presents Beta CET1 capital."),
      padColumns("Alpha Leverage Ratio        3.6%", "Beta CET1 Capital          $ 14,143"),
      padColumns("Alpha Tier 1 Leverage       7.4%", "Beta RWAs                  $ 39,746"),
      padColumns("Alpha footnote narrative.", "Beta CET1 Ratio               35.6%"),
      ...Array.from({ length: 20 }, (_, i) =>
        padColumns(`Left body prose line ${String(i + 1)}`, `Right body prose line ${String(i + 1)}`),
      ),
    ]
    const pageText = lines.join("\n")

    const leftCtx = extractItemPageContext(pageText, { x: 0.07, y: 0.12, w: 0.42, h: 0.1 })
    const rightCtx = extractItemPageContext(pageText, { x: 0.53, y: 0.12, w: 0.41, h: 0.12 })

    expect(leftCtx).toContain("Alpha Leverage Ratio 3.6%")
    expect(leftCtx).not.toContain("14,143")
    expect(leftCtx).not.toContain("39,746")

    expect(rightCtx).toContain("Beta CET1 Capital $ 14,143")
    expect(rightCtx).toContain("39,746")
    expect(rightCtx).toContain("35.6%")
    expect(rightCtx).not.toContain("Alpha Leverage")
  })

  it("captures full line width for wide boxes, expands margin if tight box is blank, and handles null/empty inputs", () => {
    const wideLine = "United States   2.3   1.4   66.0   3.1"
    const wideCtx = extractItemPageContext(wideLine, { x: 0.06, y: 0.1, w: 0.82, h: 0.7 })
    expect(wideCtx).toBe("United States 2.3 1.4 66.0 3.1")

    // Tight bbox lands on blank lines (vector chart), surrounding caption sits slightly above/below
    const chartPage = [
      "Chart 2.1 Caption: Inflation fell to 2.8%",
      ...Array.from({ length: 18 }, () => ""),
      "Source: Synthetic Statistical Office",
    ].join("\n")
    const chartCtx = extractItemPageContext(chartPage, { x: 0.1, y: 0.15, w: 0.8, h: 0.05 })
    expect(chartCtx).toContain("Inflation fell to 2.8%")

    expect(extractItemPageContext("   \n\t  ", { x: 0.1, y: 0.1, w: 0.5, h: 0.5 })).toBe("")
    expect(extractItemPageContext("Fallback\u0000\u200b text\nwith spaces", null)).toBe("Fallback text with spaces")
  })

  it("bounds output length on a word boundary and strips control characters", () => {
    const longText = Array.from({ length: 500 }, (_, i) => `metric${String(i)}`).join(" ")
    const boundedDefault = extractItemPageContext(longText, null)
    expect(boundedDefault.length).toBeLessThanOrEqual(PAGE_CONTEXT_MAX_CHARS)
    expect(boundedDefault.endsWith("metric")).toBe(false)

    const boundedShort = extractItemPageContext("alpha beta gamma delta epsilon", null, { maxChars: 17 })
    expect(boundedShort.length).toBeLessThanOrEqual(17)
    expect(boundedShort).toBe("alpha beta gamma")
  })
})
