import { describe, expect, it } from "vitest"

import { estimateIngestCost, type DensityProfile, type IngestPricing } from "../../../core/domain/ingest/estimate"

describe("ingest/estimate", () => {
  it("AC-29: low and high follow the R17 formulas with p95 density and all fallback hops priced", () => {
    const densities: DensityProfile = {
      version: "placeholder-v1",
      placeholder: true,
      medianItemsPerPage: 1.5,
      p95ItemsPerPage: 4.0,
    }
    const pricing: IngestPricing = {
      stage1PerPageMicros: 10_000,
      stage1FallbackHopsMicros: [5_000, 15_000],
      stage2MedianPerItemMicros: 20_000,
      stage2FallbackHopsMicros: [10_000, 30_000],
    }

    const est = estimateIngestCost(10, densities, () => pricing)
    // low = 10 * (10_000 + 1.5 * 20_000) = 10 * 40_000 = 400_000 micros ($0.40)
    // worst-case stage1 = 10_000 + 5_000 + 15_000 = 30_000
    // worst-case stage2 = 20_000 + 10_000 + 30_000 = 60_000
    // high = 10 * (30_000 + 4.0 * 60_000) = 10 * 270_000 = 2_700_000 micros ($2.70)
    expect(est.pages).toBe(10)
    expect(est.costMicrosLow).toBe(400_000)
    expect(est.costMicrosHigh).toBe(2_700_000)
    expect(est.lowUsd).toBeCloseTo(0.4, 6)
    expect(est.highUsd).toBeCloseTo(2.7, 6)
    expect(est.calls).toBeGreaterThan(0)
    expect(est.placeholder).toBe(true)
    expect(Number.isInteger(est.costMicrosLow)).toBe(true)
    expect(Number.isInteger(est.costMicrosHigh)).toBe(true)
  })
})
