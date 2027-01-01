import { describe, expect, it } from "vitest"

import type { PackCoverage } from "../../../core/domain/answer/binding"
import {
  quoteSupportsEntityPeriod,
  reconcileCoverageWithVerifiedQuotes,
  revertDroppedQuoteCoverage,
} from "../../../core/domain/answer/coverage"

describe("Review fix 6: strict entity+period quote support negatives and subperiod precision", () => {
  it("rejects documentTitle-only entity match when quote text does not name the entity", () => {
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Weather was unusually mild throughout 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Macro Review", period: "2025" },
      ),
    ).toBe(false)
  })

  it("requires matching specific subperiod (quarter or month) when requested period specifies one", () => {
    // Year-only quote MUST NOT satisfy requested Q2 2025
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Core inflation eased to 2.5% in 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Core inflation", period: "Q2 2025" },
      ),
    ).toBe(false)

    // Wrong quarter Q1 2025 MUST NOT satisfy Q2 2025
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Core inflation eased in Q1 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "Q1 2025",
        },
        { entity: "Core inflation", period: "Q2 2025" },
      ),
    ).toBe(false)

    // Year-only quote MUST NOT satisfy specific month 2025-05
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Core inflation eased in 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Core inflation", period: "2025-05" },
      ),
    ).toBe(false)

    // Exact matching subperiod Q2 2025 and 2025-05 / May 2025 DO satisfy
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Core inflation eased to 2.4% in Q2 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Core inflation", period: "Q2 2025" },
      ),
    ).toBe(true)

    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Core inflation eased in May 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Core inflation", period: "2025-05" },
      ),
    ).toBe(true)
  })

  it("rejects unrelated entity and period appearing only in separate sentences within one quotation", () => {
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Core inflation eased after energy fell. Employment rose sharply in 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Core inflation", period: "2025" },
      ),
    ).toBe(false)

    // Positive control: entity and period together in the same sentence within a multi-sentence quote
    expect(
      quoteSupportsEntityPeriod(
        {
          quote: "Energy costs declined. Core inflation eased to 2.4% in Q2 2025.",
          documentTitle: "Macro Review",
          editionPeriod: "2025",
        },
        { entity: "Core inflation", period: "Q2 2025" },
      ),
    ).toBe(true)
  })

  it("reconciles and reverts dropped quote coverage across year, quarter, and month period formats", () => {
    const base: PackCoverage = {
      requested: ["Core inflation Q2 2025", "Core inflation May 2025"],
      found: [],
      missing: ["Core inflation Q2 2025", "Core inflation May 2025"],
      inaccessible: 0,
      excludedSuspect: [],
    }
    const qQuarter = { quote: "Core inflation eased to 2.4% in Q2 2025.", documentTitle: "Macro Review", editionPeriod: "2025" }
    const qMonth = { quote: "Core inflation slowed in May 2025.", documentTitle: "Macro Review", editionPeriod: "2025" }

    const reconciled = reconcileCoverageWithVerifiedQuotes({
      coverage: base,
      requestedPairs: [
        { entity: "Core inflation", period: "Q2 2025" },
        { entity: "Core inflation", period: "May 2025" },
      ],
      verifiedQuotes: [qQuarter, qMonth],
    })
    expect(reconciled.found).toEqual(["Core inflation Q2 2025", "Core inflation May 2025"])
    expect(reconciled.missing).toEqual([])

    const reverted = revertDroppedQuoteCoverage({
      coverage: reconciled,
      droppedQuotes: [qQuarter, qMonth],
      survivingQuotes: [],
      survivingNumericTexts: [],
    })
    expect(reverted.found).toEqual([])
    expect(reverted.missing).toEqual(["Core inflation Q2 2025", "Core inflation May 2025"])
  })
})
