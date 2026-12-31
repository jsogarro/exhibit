import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { runP2b } from "../../../eval/tables/run"
import { validateP2bRecord } from "../../../eval/tables/record"
import type { GoldTable } from "../../../eval/tables/metrics"
import type { DoclingRunner, TableModelCaller } from "../../../eval/tables/methods"
import { noop, ROUTE } from "./fixtures"

const SECRET_CELL = "ZZ secret row header"

function goldTables(n: number): GoldTable[] {
  return Array.from({ length: n }, (_, i) => ({
    tableId: `ab12cd34ef56:${String(i + 1)}:0`,
    cells: [{ rowIndex: 0, colIndex: 0, value: 1.5, rowHeaders: [SECRET_CELL], colHeaders: ["Col"], unit: null, sign: 1 as const }],
  }))
}

const CELLS = { cells: [{ rowIndex: 0, colIndex: 0, value: 1.5, rowHeaders: [SECRET_CELL], colHeaders: ["Col"], unit: null, sign: 1 }] }

function fakeTableCaller(): TableModelCaller & { calls: number } {
  const state = { calls: 0 }
  return {
    get calls() { return state.calls },
    call() {
      state.calls += 1
      return Promise.resolve({ content: CELLS, costUsd: 0.01, latencyMs: 4 })
    },
  }
}

function fakeDocling(available: boolean): DoclingRunner {
  return { isAvailable: () => Promise.resolve(available), extract: () => Promise.resolve({ content: CELLS, latencyMs: 9 }) }
}

function base(tables: GoldTable[]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "w10l-p2b-"))
  return {
    gold: tables,
    inputs: tables.map((t) => ({ tableId: t.tableId, cropDescription: "crop" })),
    route: () => ROUTE,
    date: "2026-12-28",
    dataRoot: path.join(root, "data"),
    out: path.join(root, "out"),
    summaryDir: path.join(root, "runs"),
    maxUsd: 100,
    budget: "b",
    log: noop,
    now: () => new Date("2026-12-28T10:00:00Z"),
  }
}

describe("P2b run driver", () => {
  it("AC-97@M1: the committed record validates and holds no cell text", async () => {
    const o = base(goldTables(100))
    const res = await runP2b({ ...o, caller: fakeTableCaller(), docling: fakeDocling(true), dryRun: false })
    const text = readFileSync(res.summaryPath, "utf8")
    expect(path.basename(res.summaryPath)).toBe("p2b-2026-12-28.json")
    expect(validateP2bRecord(JSON.parse(text)).ok).toBe(true)
    expect(text).not.toContain(SECRET_CELL)
    expect(readFileSync(path.join(o.out, "p2b-record.json"), "utf8")).toContain("poppler-grid-vlm")
  })

  it("AC-97@M1: V2A-12: a missing Docling fails the P2b run before any paid call", async () => {
    const o = base(goldTables(100))
    const caller = fakeTableCaller()
    await expect(runP2b({ ...o, caller, docling: fakeDocling(false), dryRun: false })).rejects.toThrow(/Docling/)
    expect(caller.calls).toBe(0)
    expect(existsSync(o.summaryDir)).toBe(false)
  })

  it("AC-97@M1: fewer than 100 gold tables is refused before any paid call", async () => {
    const caller = fakeTableCaller()
    await expect(runP2b({ ...base(goldTables(41)), caller, docling: fakeDocling(true), dryRun: false })).rejects.toThrow(/100/)
    expect(caller.calls).toBe(0)
  })

  it("AC-97@M1: --dry-run makes zero calls, needs no Docling and reports the plan", async () => {
    const caller = fakeTableCaller()
    const res = await runP2b({ ...base(goldTables(41)), caller, docling: fakeDocling(false), dryRun: true })
    expect(res.plan.callCount).toBe(82)
    expect(res.plan.estimateUsd).toBeCloseTo(82 * ROUTE.costCeilingUsd)
    expect(res.plan.doclingAvailable).toBe(false)
    expect(caller.calls).toBe(0)
  })

  it("AC-97@M1: refuses a plan above --max-usd before the first call", async () => {
    const caller = fakeTableCaller()
    await expect(runP2b({ ...base(goldTables(100)), maxUsd: 1, caller, docling: fakeDocling(true), dryRun: false })).rejects.toThrow(/exceeded before first call/)
    expect(caller.calls).toBe(0)
  })
})
