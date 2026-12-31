import { describe, expect, it } from "vitest"

import { decideP2bMethod } from "../../../eval/tables/rule"

describe("P2b table method decision rule", () => {
  it("AC-98: the P2b rule ships Docling only on a ≥ 5-point gain with a positive Wilson lower bound", () => {
    const belowGain = decideP2bMethod({
      tsAccuracyPct: 85.0,
      doclingAccuracyPct: 89.9,
      wilsonLowerBound: 1.5,
      optionalContainer: true,
    })
    expect(belowGain.selected).toBe("poppler-grid-vlm")

    const zeroLowerBound = decideP2bMethod({
      tsAccuracyPct: 85.0,
      doclingAccuracyPct: 90.0,
      wilsonLowerBound: 0,
      optionalContainer: true,
    })
    expect(zeroLowerBound.selected).toBe("poppler-grid-vlm")

    const negativeLowerBound = decideP2bMethod({
      tsAccuracyPct: 85.0,
      doclingAccuracyPct: 90.0,
      wilsonLowerBound: -0.1,
      optionalContainer: true,
    })
    expect(negativeLowerBound.selected).toBe("poppler-grid-vlm")

    const noOptionalContainer = decideP2bMethod({
      tsAccuracyPct: 85.0,
      doclingAccuracyPct: 90.0,
      wilsonLowerBound: 0.5,
      optionalContainer: false,
    })
    expect(noOptionalContainer.selected).toBe("poppler-grid-vlm")

    const doclingShips = decideP2bMethod({
      tsAccuracyPct: 85.0,
      doclingAccuracyPct: 90.0,
      wilsonLowerBound: 0.5,
      optionalContainer: true,
    })
    expect(doclingShips.selected).toBe("docling")
  })
})
