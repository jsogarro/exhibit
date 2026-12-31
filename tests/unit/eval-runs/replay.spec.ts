import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { planChartCalls, runP2 } from "../../../eval/charts/run"
import { RunSummarySchema } from "../../../core/domain/ai/rule-table"
import { assertReplayCovers, createReplayCaller, readReplayRunId } from "../../../eval/replay"
import { parseReplayFlag } from "../../../eval/run-support"
import type { ChartModelCaller, ChartModelCallRequest } from "../../../eval/charts/types"
import { docInSplit, fakeChartCaller, makeGold, noop, ROUTE } from "./fixtures"

const GOLD = [makeGold(docInSplit("calib")), makeGold(docInSplit("test", 0), "line", 1)]
const BASE = { gold: GOLD, route: () => ROUTE, date: "2026-12-28", minCalibPerShape: 1, log: noop, now: () => new Date("2026-12-28T10:00:00Z") }

function tmp(): string {
  return mkdtempSync(path.join(os.tmpdir(), "w10p-replay-"))
}

// Runs the fake caller once and keeps its private call log, the way a real run leaves one.
async function recordRun(): Promise<{ readonly dir: string; readonly runId: string }> {
  const root = tmp()
  const out = path.join(root, "orig")
  const res = await runP2({ ...BASE, caller: fakeChartCaller(1, 0.2), dataRoot: path.join(root, "data"), out, summaryDir: path.join(root, "runs"), maxUsd: 9, budget: "b", dryRun: false })
  return { dir: out, runId: res.summary?.runId ?? "" }
}

function request(over: Partial<ChartModelCallRequest> = {}): ChartModelCallRequest {
  return { task: "extract.chart.series", method: "M2", chartId: `${docInSplit("calib")}:3:0`, prompt: "any prompt at all", ...over }
}

describe("P2 replay", () => {
  it("AC-97@M1: the replay caller answers by method, chart and task at cost 0, whatever the prompt", async () => {
    const { dir } = await recordRun()
    const replay = createReplayCaller(path.join(dir, "p2-calls.jsonl"))
    const res = await replay.call(request())
    expect(res.costUsd).toBe(0)
    expect(res.content).toMatchObject({ shape: "line" })
    await expect(replay.call(request({ method: "M4" }))).resolves.toMatchObject({ costUsd: 0 })
  })

  it("AC-97@M1: the replay caller fails a request that is not in the log instead of calling out", async () => {
    const { dir } = await recordRun()
    const replay = createReplayCaller(path.join(dir, "p2-calls.jsonl"))
    await expect(replay.call(request({ chartId: "f".repeat(64) + ":1:0" }))).rejects.toThrow(/not in the replay log/)
  })

  it("AC-97@M1: a replay is refused when any planned call is missing from the log", async () => {
    const { dir } = await recordRun()
    const lines = readFileSync(path.join(dir, "p2-calls.jsonl"), "utf8").trim().split("\n")
    const short = path.join(tmp(), "short.jsonl")
    writeFileSync(short, `${lines.slice(1).join("\n")}\n`)
    const calls = planChartCalls(GOLD, () => ROUTE, { minCalibPerShape: 1 })
    expect(() => { assertReplayCovers(createReplayCaller(path.join(dir, "p2-calls.jsonl")), calls) }).not.toThrow()
    expect(() => { assertReplayCovers(createReplayCaller(short), calls) }).toThrow(/1 of 8 planned calls are not in the replay log/)
  })

  it("AC-97@M1: a missing M5 second read is tolerated at planning time, because it is never issued when M2's read failed, but a requested one still fails the run", async () => {
    const { dir } = await recordRun()
    const lines = readFileSync(path.join(dir, "p2-calls.jsonl"), "utf8").trim().split("\n")
    const noSecond = path.join(tmp(), "no-second.jsonl")
    writeFileSync(noSecond, `${lines.filter((l) => !l.includes("extract.check.second")).join("\n")}\n`)
    const calls = planChartCalls(GOLD, () => ROUTE, { minCalibPerShape: 1 })
    expect(() => { assertReplayCovers(createReplayCaller(noSecond), calls) }).not.toThrow()
    const root = tmp()
    await expect(runP2({ ...BASE, caller: createReplayCaller(noSecond), dataRoot: path.join(root, "data"), out: path.join(root, "out"), summaryDir: path.join(root, "out"), maxUsd: 9, budget: "b", dryRun: false })).rejects.toThrow(/not in the replay log/)
  })

  it("AC-97@M1: a missing M5 second read is refused when M2's read for that chart is also missing", async () => {
    const { dir } = await recordRun()
    const lines = readFileSync(path.join(dir, "p2-calls.jsonl"), "utf8").trim().split("\n")
    const none = path.join(tmp(), "none.jsonl")
    writeFileSync(none, `${lines.filter((l) => !l.includes('"method":"M2"') && !l.includes("extract.check.second")).join("\n")}\n`)
    expect(() => { assertReplayCovers(createReplayCaller(none), planChartCalls(GOLD, () => ROUTE, { minCalibPerShape: 1 })) }).toThrow(/planned calls are not in the replay log/)
  })

  it("AC-97@M1: a missing call of any other arm is refused even when M2's read is logged", async () => {
    const { dir } = await recordRun()
    const lines = readFileSync(path.join(dir, "p2-calls.jsonl"), "utf8").trim().split("\n")
    const noM4 = path.join(tmp(), "no-m4.jsonl")
    writeFileSync(noM4, `${lines.filter((l) => !l.includes('"method":"M4"')).join("\n")}\n`)
    expect(() => { assertReplayCovers(createReplayCaller(noM4), planChartCalls(GOLD, () => ROUTE, { minCalibPerShape: 1 })) }).toThrow(/2 of 8 planned calls/)
  })

  it("AC-97@M1: a replayed run costs 0, calls no live caller and writes a summary that names the run it replays", async () => {
    const { dir, runId } = await recordRun()
    const root = tmp()
    const res = await runP2({
      ...BASE, caller: createReplayCaller(path.join(dir, "p2-calls.jsonl")), replayOf: readReplayRunId(path.join(dir, "p2-calls.jsonl")),
      dataRoot: path.join(root, "data"), out: path.join(root, "out"), summaryDir: path.join(root, "out"), maxUsd: 9, budget: "b", dryRun: false,
    })
    const s = res.summary
    if (!s) throw new Error("no summary")
    expect(RunSummarySchema.safeParse(s).success).toBe(true)
    expect(runId).toBe("p2-2026-12-28")
    expect(s.replayOf).toBe(runId)
    expect(s.runId).toBe("p2-2026-12-28-replay")
    expect(path.basename(res.summaryPath)).toBe("p2-2026-12-28-replay.json")
    expect(s.metrics["M2.costUsd"]).toBe(0)
    expect(readFileSync(res.summaryPath, "utf8")).toContain('"replayOf": "p2-2026-12-28"')
  })

  it("AC-97@M1: a live run's summary has no replayOf", async () => {
    const root = tmp()
    const live: ChartModelCaller = fakeChartCaller(1)
    const res = await runP2({ ...BASE, caller: live, dataRoot: path.join(root, "data"), out: path.join(root, "out"), summaryDir: path.join(root, "runs"), maxUsd: 9, budget: "b", dryRun: false })
    expect(res.summary).not.toHaveProperty("replayOf")
    expect(res.summary?.runId).toBe("p2-2026-12-28")
  })

  it("AC-97@M1: --replay takes a file path and is absent by default", () => {
    expect(parseReplayFlag(["--gold", "g"])).toBeUndefined()
    expect(parseReplayFlag(["--replay", "calls.jsonl"])).toBe("calls.jsonl")
    expect(() => parseReplayFlag(["--replay"])).toThrow(/--replay/)
  })

  it("AC-97@M1: the replayed run id comes from the record beside the log, and a missing record is refused", async () => {
    const { dir, runId } = await recordRun()
    expect(readReplayRunId(path.join(dir, "p2-calls.jsonl"))).toBe(runId)
    expect(() => readReplayRunId(path.join(tmp(), "p2-calls.jsonl"))).toThrow(/p2-record\.json/)
  })
})
