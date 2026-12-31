import { describe, expect, it } from "vitest"

import { confidenceFromChecks } from "../../../core/domain/extraction/charts/confidence"

const PRIMARY = { shape: "line", seriesCount: 2, yMin: 0, yMax: 10 }

describe("extraction/confidence", () => {
  it("extraction: confidence is computed by code from the second read's shape, series count and range checks, never self-reported", () => {
    const ok = { calibrationOk: true, monotoneX: true }
    expect(confidenceFromChecks(PRIMARY, { shape: "line", seriesCount: 2, yMin: 0.2, yMax: 9.8 }, ok)).toBe("high")
    // the model saying "high" changes nothing when its read disagrees
    expect(confidenceFromChecks(PRIMARY, { shape: "bar", seriesCount: 2, yMin: 0, yMax: 10, confidence: "high" }, ok)).toBe("low")
    expect(confidenceFromChecks(PRIMARY, { shape: "line", seriesCount: 3, yMin: 0, yMax: 10, confidence: "high" }, ok)).toBe("low")
    expect(confidenceFromChecks(PRIMARY, { shape: "line", seriesCount: 2, yMin: 0, yMax: 25, confidence: "high" }, ok)).toBe("low")
    // a second read that failed or is malformed gives no agreement to count
    expect(confidenceFromChecks(PRIMARY, null, ok)).toBe("medium")
    expect(confidenceFromChecks(PRIMARY, { confidence: "high" }, ok)).toBe("medium")
    // agreement with a failed code check is not high
    expect(confidenceFromChecks(PRIMARY, { shape: "line", seriesCount: 2, yMin: 0, yMax: 10 }, { calibrationOk: true, monotoneX: false })).toBe("medium")
    expect(confidenceFromChecks(PRIMARY, { shape: "line", seriesCount: 2, yMin: 0, yMax: 10 }, { calibrationOk: false, monotoneX: true })).toBe("medium")
  })
})
