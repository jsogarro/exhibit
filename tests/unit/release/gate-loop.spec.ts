import { describe, expect, it } from "vitest"

import {
  MAX_GATE_REMOVALS,
  RELEASE_GATE_ORDER,
  runReleaseGateLoop,
  type GateExecutionResult,
  type ReleaseGateId,
} from "../../../scripts/release/gate-loop"

describe("release/gate-loop", () => {
  it("AC-138: [r7#11] the release workflow repeats the gate order until no row changes and stops after three removals", async () => {
    expect(RELEASE_GATE_ORDER).toEqual(["AC-138", "AC-139", "AC-72", "AC-73", "AC-97", "AC-98"])
    expect(MAX_GATE_REMOVALS).toBe(3)

    // Case 1: AC-138 removes one row on pass 1, then AC-72 removes a row on pass 2, then pass 3 stabilizes
    const log1: string[] = []
    let rows1 = ["row-a", "row-b", "row-c"]
    const res1 = await runReleaseGateLoop({
      getTableVersion: () => `v:${rows1.join(",")}`,
      runGate: (gate: ReleaseGateId, tableVersion: string): Promise<GateExecutionResult> => {
        log1.push(`${gate}@${tableVersion}`)
        if (gate === "AC-138" && rows1.includes("row-a")) {
          return Promise.resolve({ ok: false, failingRowId: "row-a" })
        }
        if (gate === "AC-72" && rows1.includes("row-b")) {
          return Promise.resolve({ ok: false, failingRowId: "row-b" })
        }
        return Promise.resolve({ ok: true })
      },
      removeRow: (rowId: string) => {
        rows1 = rows1.filter((r) => r !== rowId)
        return Promise.resolve(`v:${rows1.join(",")}`)
      },
    })

    expect(res1.status).toBe("passed")
    expect(res1.removals).toHaveLength(2)
    expect(res1.finalTableVersion).toBe("v:row-c")
    expect(log1).toEqual([
      "AC-138@v:row-a,row-b,row-c",
      "AC-138@v:row-b,row-c",
      "AC-139@v:row-b,row-c",
      "AC-72@v:row-b,row-c",
      "AC-138@v:row-c",
      "AC-139@v:row-c",
      "AC-72@v:row-c",
      "AC-73@v:row-c",
      "AC-97@v:row-c",
      "AC-98@v:row-c",
    ])

    // Case 2: stops after 3 removals and never performs a 4th removal
    let rows2 = ["r1", "r2", "r3", "r4"]
    let callsAfterThird = 0
    const res2 = await runReleaseGateLoop({
      getTableVersion: () => `v:${rows2.join(",")}`,
      runGate: (gate: ReleaseGateId): Promise<GateExecutionResult> => {
        if (rows2.length <= 1) callsAfterThird += 1
        if (gate === "AC-138" && rows2.length > 0) {
          return Promise.resolve({ ok: false, failingRowId: rows2[0] })
        }
        return Promise.resolve({ ok: true })
      },
      removeRow: (rowId: string) => {
        rows2 = rows2.filter((r) => r !== rowId)
        return Promise.resolve(`v:${rows2.join(",")}`)
      },
    })

    expect(res2.status).toBe("stopped_max_removals")
    expect(res2.removals).toHaveLength(3)
    expect(rows2).toEqual(["r4"])
    expect(callsAfterThird).toBe(0)
  })
})
