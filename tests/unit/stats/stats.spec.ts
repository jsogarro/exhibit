import { describe, expect, it } from "vitest"

import { adopt, pairedOutcome, wilson } from "../../../core/domain/stats"

const WILSON_CASES: readonly (readonly [number, number, number, number])[] = [
  [18, 20, 0.698966, 0.972134],
  [0, 10, 0, 0.277533],
  [12, 15, 0.548146, 0.929525],
  [6, 6, 0.609666, 1],
  [40, 40, 0.912378, 1],
]

const ADOPT_CASES: readonly {
  readonly label: string
  readonly wins: number
  readonly losses: number
  readonly expected: boolean
}[] = [
  { label: "wins < 2 * losses (9 vs 5)", wins: 9, losses: 5, expected: false },
  { label: "wins - losses < 4 (3 vs 0)", wins: 3, losses: 0, expected: false },
  { label: "wins - losses < 4 (5 vs 2)", wins: 5, losses: 2, expected: false },
  {
    label: "passes ratio and margin but Wilson lower bound <= 0.5 (5 vs 1)",
    wins: 5,
    losses: 1,
    expected: false,
  },
  {
    label: "passes ratio and margin but Wilson lower bound <= 0.5 (8 vs 4)",
    wins: 8,
    losses: 4,
    expected: false,
  },
  { label: "zero wins and losses", wins: 0, losses: 0, expected: false },
  { label: "6 wins 0 losses (Wilson lo 0.610 > 0.5)", wins: 6, losses: 0, expected: true },
  { label: "4 wins 0 losses (Wilson lo 0.510 > 0.5)", wins: 4, losses: 0, expected: true },
  { label: "12 wins 3 losses (Wilson lo 0.548 > 0.5)", wins: 12, losses: 3, expected: true },
]

describe("wilson", () => {
  it("computes wilson(k, n) to 6 decimals for five reference pairs", () => {
    for (const [k, n, lo, hi] of WILSON_CASES) {
      const [actualLo, actualHi] = wilson(k, n)
      expect(actualLo).toBeCloseTo(lo, 6)
      expect(actualHi).toBeCloseTo(hi, 6)
    }
  })

  it("rejects out-of-range inputs", () => {
    expect(() => wilson(0, 0)).toThrow()
    expect(() => wilson(-1, 5)).toThrow()
    expect(() => wilson(6, 5)).toThrow()
  })
})

describe("pairedOutcome", () => {
  it("counts wins, losses, and ties over aligned reciprocal-rank arrays", () => {
    expect(pairedOutcome([1, 0.5, 0], [0.5, 0.5, 1])).toEqual({
      wins: 1,
      losses: 1,
      ties: 1,
    })
  })

  it("throws when array lengths differ", () => {
    expect(() => pairedOutcome([1, 0.5], [1])).toThrow()
  })
})

describe("adopt", () => {
  it("applies ratio, margin, and Wilson lower-bound rules across all cases", () => {
    for (const tc of ADOPT_CASES) {
      expect(adopt({ wins: tc.wins, losses: tc.losses }), tc.label).toBe(tc.expected)
    }
  })

  it("rejects negative or non-integer wins and losses", () => {
    expect(() => adopt({ wins: -1, losses: 0 })).toThrow()
    expect(() => adopt({ wins: 1.5, losses: 0 })).toThrow()
  })
})
