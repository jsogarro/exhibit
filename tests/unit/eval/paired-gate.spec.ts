import { expect, it } from "vitest"
import { pairedGate } from "../../../eval/stats"

it("AC-72: the paired gate rejects a change that regresses any slice even when the total passes", () => {
  const win = { candidate: 1, baseline: 0, shape: "line", queryClass: "exact" }
  const wins = Array.from({ length: 40 }, () => win)
  expect(pairedGate(wins).adopt).toBe(true)
  expect(pairedGate(wins.slice(0, 3)).adopt).toBe(false)
  for (const slice of [{ shape: "bar" }, { queryClass: "edition" }]) {
    const loss = { ...win, ...slice, candidate: 0, baseline: 1 }
    expect(pairedGate([...wins, loss]).adopt).toBe(true)
    expect(pairedGate([...wins, ...Array.from({ length: 6 }, () => loss)]).adopt).toBe(false)
  }
})
