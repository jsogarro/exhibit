import { describe, expect, it } from "vitest"

import {
  adopt,
  bootstrapInterval,
  pairedDiffWilsonLowerBound,
  pairedOutcome,
  quantile,
  wilson,
  wilsonInterval,
} from "../../../eval/stats"

describe("eval/stats", () => {
  it("AC-97@M1: interval helpers wrap core/domain/stats", () => {
    expect(wilson(18, 20)).toEqual(wilson(18, 20))
    const wi = wilsonInterval(18, 20)
    expect(wi.point).toBeCloseTo(0.9, 6)
    expect(wi.low).toBeCloseTo(0.698966, 6)
    expect(wi.high).toBeCloseTo(0.972134, 6)
    expect(wi.n).toBe(20)

    expect(wilsonInterval(0, 0)).toEqual({ point: 0, low: 0, high: 1, n: 0 })

    expect(pairedOutcome([1, 0.5, 0], [0.5, 0.5, 1])).toEqual({ wins: 1, losses: 1, ties: 1 })
    expect(adopt({ wins: 12, losses: 3 })).toBe(true)

    const values = Array.from({ length: 41 }, (_, i) => i)
    expect(quantile(values, 0.5)).toBeCloseTo(20, 6)
    expect(quantile(values, 0.9)).toBeCloseTo(36, 6)
    expect(quantile(values, 0.95)).toBeCloseTo(38, 6)
    expect(quantile(values, 0.975)).toBeCloseTo(39, 6)

    const boot1 = bootstrapInterval(values, (xs) => quantile(xs, 0.5), {
      resamples: 500,
      seed: 123,
    })
    const boot2 = bootstrapInterval(values, (xs) => quantile(xs, 0.5), {
      resamples: 500,
      seed: 123,
    })
    expect(boot1).toEqual(boot2)
    expect(boot1.point).toBeCloseTo(20, 6)
    expect(boot1.low).toBeLessThanOrEqual(boot1.point)
    expect(boot1.high).toBeGreaterThanOrEqual(boot1.point)
    expect(boot1.n).toBe(41)

    expect(bootstrapInterval([], (xs) => quantile(xs, 0.5))).toEqual({
      point: 0,
      low: 0,
      high: 0,
      n: 0,
    })

    expect(pairedDiffWilsonLowerBound(10, 0, 100)).toBeGreaterThan(0)
    expect(pairedDiffWilsonLowerBound(1, 0, 20)).toBeLessThan(0)
    expect(pairedDiffWilsonLowerBound(0, 0, 100)).toBe(0)
  })
})
