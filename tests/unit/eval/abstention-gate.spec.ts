import { expect, it } from "vitest"
import { abstentionGate } from "../../../scripts/eval/abstention"

const base = { falseAnswers: 2, abstainExpected: 150, recalled: 110, answerable: 150 }

it("AC-73: both Wilson limits and both minimum cohort sizes gate abstention", () => {
  expect(abstentionGate(base).pass).toBe(true)
  for (const changes of [{ abstainExpected: 149 }, { answerable: 149 }, { falseAnswers: 3 }, { recalled: 100 }]) {
    expect(abstentionGate({ ...base, ...changes }).pass).toBe(false)
  }
})

it("AC-73: calibration may raise the answerable recall floor and never lower it", () => {
  expect(abstentionGate(base, 0.7).pass).toBe(false)
  expect(abstentionGate({ ...base, recalled: 90 }, 0.4).pass).toBe(false)
})
