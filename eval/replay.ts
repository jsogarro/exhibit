import { readFileSync } from "node:fs"
import * as path from "node:path"

import type { PlannedCall } from "../scripts/lib/paid-preflight"
import type { ChartModelCaller, ChartModelCallResponse } from "./charts/types"

const keyOf = (method: string, chartId: string, task: string): string => `${method}|${chartId}|${task}`

export interface ReplayCaller extends ChartModelCaller {
  has(method: string, chartId: string, task: string): boolean
}

// Answers from the private call log written by logChartCalls, at cost 0 and with no network. The prompt is not part of
// the key: a rescore changes the scorer, not what was asked.
export function createReplayCaller(file: string): ReplayCaller {
  const logged = new Map<string, ChartModelCallResponse>()
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") {
      continue
    }
    const entry = JSON.parse(line) as { method: string; task: string; chartId: string; response: ChartModelCallResponse }
    logged.set(keyOf(entry.method, entry.chartId, entry.task), entry.response)
  }
  return {
    has: (method, chartId, task) => logged.has(keyOf(method, chartId, task)),
    call(req) {
      const hit = logged.get(keyOf(req.method, req.chartId, req.task))
      return hit ? Promise.resolve({ ...hit, costUsd: 0 }) : Promise.reject(new Error(`${req.task} for ${req.method} is not in the replay log`))
    },
  }
}

// Planned calls carry caseId "<arm>:<chartId>"; the arm is the method that logged the call. Counts only: no corpus ids.
// M5's second read is planned for every chart but the original run skipped it when M2's base read failed validation,
// so it may be absent when M2's read is logged. If the replay then asks for it, call() fails the run.
export function assertReplayCovers(replay: ReplayCaller, calls: readonly PlannedCall[]): void {
  const missing = calls.filter((c) => {
    const split = c.caseId.indexOf(":")
    const arm = c.caseId.slice(0, split)
    const chartId = c.caseId.slice(split + 1)
    if (replay.has(arm, chartId, c.task)) {
      return false
    }
    return !(arm === "M5" && replay.has("M2", chartId, "extract.chart.series"))
  })
  if (missing.length > 0) {
    throw new Error(`Replay refused: ${String(missing.length)} of ${String(calls.length)} planned calls are not in the replay log`)
  }
}

// The run being rescored, read from the record the run wrote beside its call log.
export function readReplayRunId(callsFile: string): string {
  const recordFile = path.join(path.dirname(callsFile), "p2-record.json")
  let record: { summary?: { runId?: string } | null }
  try {
    record = JSON.parse(readFileSync(recordFile, "utf8")) as typeof record
  } catch {
    throw new Error(`Replay needs the run's record beside the log: ${recordFile}`)
  }
  const runId = record.summary?.runId
  if (!runId) {
    throw new Error("Replay needs a record of a full run (a --limit canary has no summary)")
  }
  return runId
}
