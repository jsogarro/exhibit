import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { chartInputJsonSchemas, type ChartShape } from "../../core/domain/charts/inputs"
import { createPaidPreflight, type PlannedCall } from "../../scripts/lib/paid-preflight"
import {
  assertRealRoute,
  describePlan,
  guardChartCaller,
  logChartCalls,
  plannedCall,
  type PlanSummary,
  proxyNotices,
  shareIdenticalReads,
  type RouteLookup,
} from "../run-support"
import type { GoldChart } from "./gold"
import { type ChartHarnessOptions, type ChartHarnessResult, runChartHarness } from "./harness"
import { createM2Method, createM4Method, createM5Method, createPathIMethod } from "./methods"
import { CS_ERROR_ABS_MIN_CHARTS, limitCharts, splitChartGold } from "./split"
import { type ChartMethod, type ChartModelCaller, formatChartId } from "./types"

export const P2_ARMS = ["M2", "M4", "M5", "path-i"] as const
type Arm = (typeof P2_ARMS)[number]
const SERIES = "extract.chart.series" as const
const SECOND = "extract.check.second" as const
type ChartTask = typeof SERIES | typeof SECOND

// M5's base read is M2's call (shared at run time), so only its second read is planned.
const CALLS_PER_ARM: Readonly<Record<Arm, readonly ChartTask[]>> = {
  M2: [SERIES],
  M4: [SERIES],
  M5: [SECOND],
  "path-i": [SERIES],
}

export interface P2SummaryJson {
  readonly schemaVersion: "cs.eval.run/1"
  readonly runId: string
  readonly gateId: "P2"
  readonly task: typeof SERIES
  readonly model: string
  readonly provider: string
  readonly tableVersion: string
  readonly promptSha256: string
  readonly schemaSha256: string
  readonly result: "pass"
  readonly metrics: Readonly<Record<string, number>>
  readonly errorAbsByShape: Readonly<Record<string, { readonly errorAbs: number; readonly calibCount: number }>>
  readonly createdAt: string
  // Set when the metrics were rescored from the logged calls of this run, not from new model calls.
  readonly replayOf?: string
}

export interface P2RunOptions {
  readonly gold: readonly GoldChart[]
  readonly caller: ChartModelCaller
  readonly route: RouteLookup
  readonly maxUsd: number
  readonly budget: string
  readonly dryRun: boolean
  readonly date: string
  readonly dataRoot: string
  readonly out: string
  readonly summaryDir: string
  readonly limit?: number
  readonly replayOf?: string
  readonly inputFor?: ChartHarnessOptions["inputFor"]
  readonly minCalibPerShape?: number
  readonly now?: () => Date
  readonly log?: (line: string) => void
}

export interface P2RunResult {
  readonly plan: PlanSummary
  readonly summary: P2SummaryJson | null
  readonly summaryPath: string
}

export function planChartCalls(gold: readonly GoldChart[], route: RouteLookup, opts: { readonly minCalibPerShape?: number; readonly limit?: number } = {}): PlannedCall[] {
  const run = limitCharts(splitChartGold(gold, { minCalibPerShape: opts.minCalibPerShape ?? CS_ERROR_ABS_MIN_CHARTS }), opts.limit)
  return [...run.calib, ...run.test].flatMap((chart) =>
    P2_ARMS.flatMap((arm) =>
      CALLS_PER_ARM[arm].map((task) => plannedCall(route(task), task, `${arm}:${formatChartId(chart.ref)}`)),
    ),
  )
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function promptSha256(): string {
  const dir = path.resolve(import.meta.dirname, "prompts")
  return sha256(readdirSync(dir).toSorted().map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n--\n"))
}

type MetricEntry = readonly [string, number]

function partitionMetrics(arm: Arm, partition: "calib" | "test", report: ChartHarnessResult["calibReport"]): MetricEntry[] {
  return Object.entries(report.byShape).flatMap(([shape, s]): MetricEntry[] => {
    const prefix = `${arm}.${partition}.${shape}`
    return [
      [`${prefix}.charts`, s.chartCount],
      [`${prefix}.seriesRecall`, s.seriesRecall.point],
      [`${prefix}.medianPointErrorPct`, s.medianPointErrorPct.point],
      [`${prefix}.p975PointErrorPct`, s.p975PointErrorPct.point],
    ]
  })
}

function armMetrics(arm: Arm, result: ChartHarnessResult, costUsd: number): MetricEntry[] {
  return [
    [`${arm}.costUsd`, costUsd],
    [`${arm}.failed`, result.calibReport.totalFailed + result.testReport.totalFailed],
    ...partitionMetrics(arm, "calib", result.calibReport),
    ...partitionMetrics(arm, "test", result.testReport),
  ]
}

function armErrorAbs(arm: Arm, result: ChartHarnessResult): [string, { errorAbs: number; calibCount: number }][] {
  const entries = Object.entries(result.calibErrorAbs) as [ChartShape, ChartHarnessResult["calibErrorAbs"][ChartShape]][]
  return entries.flatMap(([shape, e]) => (e.eligible && e.errorAbsPct !== null ? [[`${arm}.${shape}`, { errorAbs: e.errorAbsPct, calibCount: e.calibCount }] as [string, { errorAbs: number; calibCount: number }]] : []))
}

export function buildP2Summary(params: {
  readonly results: Readonly<Record<Arm, ChartHarnessResult>>
  readonly costByArm: Readonly<Record<Arm, number>>
  readonly route: RouteLookup
  readonly date: string
  readonly now: Date
  readonly replayOf?: string
}): P2SummaryJson {
  const metrics = P2_ARMS.flatMap((arm) => armMetrics(arm, params.results[arm], params.costByArm[arm]))
  const series = params.route(SERIES)
  return {
    schemaVersion: "cs.eval.run/1",
    runId: `p2-${params.date}${params.replayOf ? "-replay" : ""}`,
    gateId: "P2",
    task: SERIES,
    model: series.model,
    provider: series.provider,
    tableVersion: series.tableVersion,
    promptSha256: promptSha256(),
    schemaSha256: sha256(JSON.stringify(chartInputJsonSchemas())),
    result: "pass",
    metrics: Object.fromEntries(metrics.filter(([, v]) => Number.isFinite(v))),
    errorAbsByShape: Object.fromEntries(P2_ARMS.flatMap((arm) => armErrorAbs(arm, params.results[arm]))),
    createdAt: params.now.toISOString(),
    ...(params.replayOf ? { replayOf: params.replayOf } : {}),
  }
}

function tallyReasons(failures: ChartHarnessResult["failures"]): Record<string, number> {
  const tally: Record<string, number> = {}
  for (const f of failures) {
    tally[f.reason] = (tally[f.reason] ?? 0) + 1
  }
  return tally
}

function armLine(arm: Arm, result: ChartHarnessResult): string {
  const failed = result.failures.length
  const total = result.calibReport.totalCharts + result.testReport.totalCharts
  const reasons = Object.entries(tallyReasons(result.failures)).map(([r, n]) => `${r} ×${String(n)}`).join(", ")
  return `${arm}: ${String(total - failed)} ok, ${String(failed)} failed${reasons ? ` (${reasons})` : ""}`
}

function methodFor(arm: Arm): ChartMethod {
  switch (arm) {
    case "M2": return createM2Method()
    case "M4": return createM4Method()
    case "M5": return createM5Method(createM2Method())
    case "path-i": return createPathIMethod()
  }
}

export async function runP2(options: P2RunOptions): Promise<P2RunResult> {
  const log = options.log ?? ((line: string) => { console.log(line) })
  const minCalib = options.minCalibPerShape ?? CS_ERROR_ABS_MIN_CHARTS
  const calls = planChartCalls(options.gold, options.route, { minCalibPerShape: minCalib, limit: options.limit })
  const plan = describePlan(calls)
  const summaryPath = path.join(options.summaryDir, `p2-${options.date}${options.replayOf ? "-replay" : ""}.json`)
  if (options.dryRun) {
    log(`[dry-run] P2: ${String(plan.callCount)} calls, estimate up to $${plan.estimateUsd.toFixed(4)} (route ceilings)`)
    plan.lines.forEach(log)
    proxyNotices(options.route, [SERIES, SECOND]).forEach(log)
    return { plan, summary: null, summaryPath }
  }
  assertRealRoute(options.route(SERIES), SERIES)
  assertRealRoute(options.route(SECOND), SECOND)

  const guard = createPaidPreflight({ maxUsd: options.maxUsd, budget: options.budget, calls, dataRoot: options.dataRoot, log })
  mkdirSync(options.out, { recursive: true })
  const guarded = shareIdenticalReads(logChartCalls(
    guardChartCaller(options.caller, guard, (req) => plannedCall(options.route(req.task), req.task, `${req.method}:${req.chartId}`)),
    path.join(options.out, "p2-calls.jsonl"),
  ))

  const results = {} as Record<Arm, ChartHarnessResult>
  const costByArm = {} as Record<Arm, number>
  for (const arm of P2_ARMS) {
    const before = guard.getSpentUsd()
    results[arm] = await runChartHarness({ gold: options.gold, method: methodFor(arm), caller: guarded, inputFor: options.inputFor, minCalibPerShape: minCalib, limit: options.limit })
    costByArm[arm] = guard.getSpentUsd() - before
  }

  // A canary covers too few charts for a summary that could pass a gate, so it keeps only the private record.
  const summary = options.limit === undefined ? buildP2Summary({ results, costByArm, route: options.route, date: options.date, now: (options.now ?? (() => new Date()))(), replayOf: options.replayOf }) : null
  const arms = Object.fromEntries(P2_ARMS.map((a) => [a, { calibReport: results[a].calibReport, testReport: results[a].testReport, calibErrorAbs: results[a].calibErrorAbs, failures: results[a].failures, failureReasons: tallyReasons(results[a].failures) }]))
  writeFileSync(path.join(options.out, "p2-record.json"), `${JSON.stringify({ kind: "p2", budget: options.budget, spentUsd: guard.getSpentUsd(), limit: options.limit ?? null, summary, arms }, null, 2)}\n`)
  if (!summary) {
    for (const a of P2_ARMS) {
      log(armLine(a, results[a]))
    }
    return { plan, summary, summaryPath }
  }
  mkdirSync(options.summaryDir, { recursive: true })
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  return { plan, summary, summaryPath }
}
