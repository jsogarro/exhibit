import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { runP2 } from "../../../eval/charts/run"
import { RunSummarySchema } from "../../../core/domain/ai/rule-table"
import { docInSplit, fakeChartCaller, makeGold, noop, ROUTE, SECRET_SERIES, SECRET_TITLE } from "./fixtures"

function dirs() {
  const root = mkdtempSync(path.join(os.tmpdir(), "w10l-p2-"))
  return { dataRoot: path.join(root, "data"), out: path.join(root, "out"), summaryDir: path.join(root, "runs") }
}

const GOLD = [makeGold(docInSplit("calib")), makeGold(docInSplit("test", 0), "line", 1), makeGold(docInSplit("dev"))]
const BASE = { gold: GOLD, route: () => ROUTE, date: "2026-12-28", minCalibPerShape: 1, log: noop, now: () => new Date("2026-12-28T10:00:00Z") }

describe("P2 run driver", () => {
  it("AC-97@M1: --dry-run makes zero calls and reports the planned call count and estimate", async () => {
    const caller = fakeChartCaller(0)
    const d = dirs()
    const res = await runP2({ ...BASE, caller, ...d, maxUsd: 1, budget: "b", dryRun: true })
    // 2 evaluated charts (calib + test; dev is not run) x (M2 1 + M4 1 + M5 second read 1 + path-i 1) calls; M5 shares M2's base read
    expect(res.plan.callCount).toBe(8)
    expect(res.plan.estimateUsd).toBeCloseTo(8 * ROUTE.costCeilingUsd)
    expect(caller.requests).toHaveLength(0)
    expect(existsSync(d.out)).toBe(false)
    expect(existsSync(d.summaryDir)).toBe(false)
  })

  it("AC-97@M1: M5 reuses M2's base read: N series calls for M2+M5 together plus N second reads, not 2N", async () => {
    const caller = fakeChartCaller(1)
    await runP2({ ...BASE, caller, ...dirs(), maxUsd: 9, budget: "b", dryRun: false })
    const n = 2
    const m2Reads = caller.requests.filter((r) => r.task === "extract.chart.series" && r.method === "M2")
    expect(m2Reads).toHaveLength(n)
    expect(caller.requests.filter((r) => r.task === "extract.check.second")).toHaveLength(n)
    expect(caller.requests.filter((r) => r.method === "M5" && r.task === "extract.chart.series")).toHaveLength(0)
    expect(caller.requests).toHaveLength(4 * n)
  })

  it("AC-97@M1: a dry-run says when the estimate is borrowed because no route exists", async () => {
    const lines: string[] = []
    await runP2({ ...BASE, route: () => ({ ...ROUTE, proxy: true }), caller: fakeChartCaller(0), ...dirs(), maxUsd: 1, budget: "b", dryRun: true, log: (l) => lines.push(l) })
    expect(lines.join("\n")).toMatch(/no route for extract\.chart\.series/)
  })

  it("AC-97@M1: refuses a plan whose worst case exceeds --max-usd before the first call", async () => {
    const caller = fakeChartCaller(0)
    await expect(runP2({ ...BASE, caller, ...dirs(), maxUsd: 0.3, budget: "b", dryRun: false })).rejects.toThrow(/exceeded before first call/)
    expect(caller.requests).toHaveLength(0)
  })

  it("AC-97@M1: refuses a real run when the task has no route (proxy estimate only)", async () => {
    const caller = fakeChartCaller(0)
    await expect(runP2({ ...BASE, route: () => ({ ...ROUTE, proxy: true }), caller, ...dirs(), maxUsd: 9, budget: "b", dryRun: false })).rejects.toThrow(/no route/i)
    expect(caller.requests).toHaveLength(0)
  })

  it("AC-97@M1: scores a tiny synthetic gold set, per shape p97.5 error and calib chart count", async () => {
    const d = dirs()
    const res = await runP2({ ...BASE, caller: fakeChartCaller(1), ...d, maxUsd: 9, budget: "b", dryRun: false })
    const s = res.summary
    if (!s) throw new Error("no summary")
    expect(RunSummarySchema.safeParse(s).success).toBe(true)
    expect(s.gateId).toBe("P2")
    expect(s.task).toBe("extract.chart.series")
    // every point is 1 unit off on a span of 10: 10 % of span, in every arm
    for (const arm of ["M2", "M4", "M5", "path-i"]) {
      expect(s.errorAbsByShape[`${arm}.line`].errorAbs).toBeCloseTo(10, 6)
      expect(s.errorAbsByShape[`${arm}.line`].calibCount).toBe(1)
      expect(s.metrics[`${arm}.test.line.p975PointErrorPct`]).toBeCloseTo(10, 6)
    }
    expect(s.metrics["M2.costUsd"]).toBeCloseTo(0.02)
    expect(s.metrics["M5.costUsd"]).toBeCloseTo(0.02) // second read only; the base read is paid in the M2 arm
  })

  it("AC-97@M1: the committed summary holds no corpus text; the private record does", async () => {
    const d = dirs()
    const res = await runP2({ ...BASE, caller: fakeChartCaller(0), ...d, maxUsd: 9, budget: "b", dryRun: false })
    const committed = readFileSync(res.summaryPath, "utf8")
    expect(path.basename(res.summaryPath)).toBe("p2-2026-12-28.json")
    expect(committed).not.toContain(SECRET_SERIES)
    expect(committed).not.toContain(SECRET_TITLE)
    expect(committed).not.toContain(docInSplit("calib"))
    const calls = readFileSync(path.join(d.out, "p2-calls.jsonl"), "utf8")
    expect(calls).toContain(SECRET_SERIES)
    expect(existsSync(path.join(d.out, "p2-record.json"))).toBe(true)
  })

  it("AC-97@M1: a mid-run cap stop keeps the calls made so far in the private log", async () => {
    const d = dirs()
    await expect(runP2({ ...BASE, caller: fakeChartCaller(0, 0.2), ...d, maxUsd: 0.6, budget: "b", dryRun: false })).rejects.toThrow(/exhausted/)
    const lines = readFileSync(path.join(d.out, "p2-calls.jsonl"), "utf8").trim().split("\n")
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.length).toBeLessThan(10)
  })

  it("AC-97@M1: the crop image and text layer reach the caller", async () => {
    const caller = fakeChartCaller(0)
    await runP2({ ...BASE, caller, ...dirs(), maxUsd: 9, budget: "b", dryRun: false, inputFor: () => ({ cropDescription: "c", textLayer: "layer-text", imageDataUrl: "data:image/jpeg;base64,AAAA" }) })
    expect(caller.requests.every((r) => r.imageDataUrl === "data:image/jpeg;base64,AAAA")).toBe(true)
    expect(caller.requests.every((r) => r.prompt.includes("layer-text"))).toBe(true)
  })

  it("AC-97@M1: the private record lists every failed chart with its reason and a reason tally per arm", async () => {
    const d = dirs()
    const invented = { ...fakeChartCaller(0), call: () => Promise.resolve({ content: { chart_shape: "line" }, costUsd: 0.01, latencyMs: 5 }) }
    await runP2({ ...BASE, caller: invented, ...d, maxUsd: 9, budget: "b", dryRun: false })
    const record = JSON.parse(readFileSync(path.join(d.out, "p2-record.json"), "utf8")) as { arms: Record<string, { failures: { chartId: string; reason: string; detail?: string }[]; failureReasons: Record<string, number> }> }
    expect(record.arms.M2.failures).toHaveLength(2)
    expect(record.arms.M2.failures[0]).toMatchObject({ chartId: `${docInSplit("calib")}:3:0`, reason: "invalid_schema" })
    expect(record.arms.M2.failures[0].detail).toContain("chart_shape")
    expect(record.arms.M2.failureReasons).toEqual({ invalid_schema: 2 })
    expect(record.arms.M5.failureReasons).toEqual({ invalid_schema: 2 })
    expect(record.arms["path-i"].failureReasons).toEqual({ no_tool_call: 2 })
  })

  it("AC-97@M1: --limit n runs the first n charts per arm in calib-then-test order, writes no committable summary and prints per-arm counts", async () => {
    const d = dirs()
    const caller = fakeChartCaller(1)
    const lines: string[] = []
    const res = await runP2({ ...BASE, caller, ...d, maxUsd: 9, budget: "b", dryRun: false, limit: 1, log: (l) => lines.push(l) })
    expect(res.summary).toBeNull()
    expect(existsSync(d.summaryDir)).toBe(false)
    expect(existsSync(res.summaryPath)).toBe(false)
    expect(caller.requests.every((r) => r.chartId === `${docInSplit("calib")}:3:0`)).toBe(true)
    // M2, M4 and path-i read once; M5 shares M2's read and adds only its second read
    expect(caller.requests).toHaveLength(4)
    const out = lines.join("\n")
    expect(out).toMatch(/M2: 1 ok, 0 failed/)
    expect(out).toMatch(/path-i: 1 ok, 0 failed/)
    expect(existsSync(path.join(d.out, "p2-record.json"))).toBe(true)
  })

  it("AC-97@M1: --limit sizes the spend plan to the limited call count and reports failure reasons", async () => {
    const lines: string[] = []
    const res = await runP2({ ...BASE, caller: fakeChartCaller(0), ...dirs(), maxUsd: 1, budget: "b", dryRun: true, limit: 1, log: (l) => lines.push(l) })
    expect(res.plan.callCount).toBe(4)
    const invented = { ...fakeChartCaller(0), call: () => Promise.resolve({ content: { chart_shape: "line" }, costUsd: 0.01, latencyMs: 5 }) }
    const out: string[] = []
    await runP2({ ...BASE, caller: invented, ...dirs(), maxUsd: 9, budget: "b", dryRun: false, limit: 2, log: (l) => out.push(l) })
    expect(out.join("\n")).toMatch(/M2: 0 ok, 2 failed \(invalid_schema ×2\)/)
  })
})
