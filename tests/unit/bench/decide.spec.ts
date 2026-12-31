import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  decideCandidate,
  decideG6b,
  decideOss,
  type CandidateMetrics,
  type G6bInput,
} from "../../../bench/vector/decide"
import { wilson } from "../../../core/domain/stats"

interface GateFixtures {
  readonly exactBoundaryPass: CandidateMetrics
  readonly aboveBoundaryPass: CandidateMetrics
  readonly failG1License: CandidateMetrics
  readonly failG2Daemon: CandidateMetrics
  readonly failG3UnfilteredJustBelow: CandidateMetrics
  readonly failG3FilteredJustBelow: CandidateMetrics
  readonly failG4P95JustAbove: CandidateMetrics
  readonly failG5RebuildJustAbove: CandidateMetrics
  readonly failG6HitAt1JustBelow: CandidateMetrics
  readonly g6bCases: readonly {
    readonly name: string
    readonly input: G6bInput
    readonly expectedSwitch: boolean
  }[]
}

const fixtures = JSON.parse(
  readFileSync(path.resolve("bench/vector/fixtures/oss-gates.json"), "utf8"),
) as GateFixtures

describe("bench/vector/decide", () => {
  it("AC-96@M1: decide reproduces the OSS verdict table at every gate boundary", () => {
    const exact = decideCandidate(fixtures.exactBoundaryPass)
    expect(exact.verdict).toBe("accept")
    expect(exact.gates.g1.passed).toBe(true)
    expect(exact.gates.g2.passed).toBe(true)
    expect(exact.gates.g3.passed).toBe(true)
    expect(exact.gates.g4.passed).toBe(true)
    expect(exact.gates.g5.passed).toBe(true)
    expect(exact.gates.g6.passed).toBe(true)
    expect(exact.gates.g6.wilsonInterval).toEqual(wilson(7, 10))

    const above = decideCandidate(fixtures.aboveBoundaryPass)
    expect(above.verdict).toBe("accept")

    const failG1 = decideCandidate(fixtures.failG1License)
    expect(failG1.gates.g1.passed).toBe(false)
    expect(failG1.verdict).toBe("reject")

    const failG2 = decideCandidate(fixtures.failG2Daemon)
    expect(failG2.gates.g2.passed).toBe(false)
    expect(failG2.verdict).toBe("reject")

    const failG3Unf = decideCandidate(fixtures.failG3UnfilteredJustBelow)
    expect(failG3Unf.gates.g3.passed).toBe(false)
    expect(failG3Unf.verdict).toBe("escalate_to_owner")

    const failG3Filt = decideCandidate(fixtures.failG3FilteredJustBelow)
    expect(failG3Filt.gates.g3.passed).toBe(false)
    expect(failG3Filt.verdict).toBe("escalate_to_owner")

    const failG4 = decideCandidate(fixtures.failG4P95JustAbove)
    expect(failG4.gates.g4.passed).toBe(false)
    expect(failG4.verdict).toBe("escalate_to_owner")

    const failG5 = decideCandidate(fixtures.failG5RebuildJustAbove)
    expect(failG5.gates.g5.passed).toBe(false)
    expect(failG5.verdict).toBe("escalate_to_owner")

    const failG6 = decideCandidate(fixtures.failG6HitAt1JustBelow)
    expect(failG6.gates.g6.passed).toBe(false)
    expect(failG6.verdict).toBe("escalate_to_owner")

    for (const row of fixtures.g6bCases) {
      const g6b = decideG6b(row.input)
      expect(g6b.switchTokenizer, row.name).toBe(row.expectedSwitch)
    }
  })

  it("AC-96@M1: a failing G3-G5 never selects a daemon store", () => {
    const decision = decideOss([fixtures.failG4P95JustAbove, fixtures.failG2Daemon])
    expect(decision.verdict).toBe("escalate_to_owner")
    expect(decision.selectedCandidate).toBeNull()

    const g3Fail = decideOss([fixtures.failG3FilteredJustBelow, fixtures.failG2Daemon])
    expect(g3Fail.verdict).toBe("escalate_to_owner")
    expect(g3Fail.selectedCandidate).toBeNull()

    const g5Fail = decideOss([fixtures.failG5RebuildJustAbove, fixtures.failG2Daemon])
    expect(g5Fail.verdict).toBe("escalate_to_owner")
    expect(g5Fail.selectedCandidate).toBeNull()

    const passing = decideOss([fixtures.failG2Daemon, fixtures.exactBoundaryPass])
    expect(passing.verdict).toBe("accept")
    expect(passing.selectedCandidate).toBe("sqlite-vec")
  })
})
