import { appendFileSync, mkdirSync } from "node:fs"
import * as path from "node:path"

import {
  type PaidPreflightGuard,
  type PlannedCall,
  parsePaidCliFlags,
} from "../scripts/lib/paid-preflight"
import type { ChartModelCaller, ChartModelCallRequest, ChartModelCallResponse } from "./charts/types"
import type { TableModelCaller } from "./tables/methods"

export interface RunFlags {
  readonly gold: string
  readonly pdfs: string
  readonly out: string
  readonly maxUsd: number
  readonly budget: string
  readonly dryRun: boolean
  readonly date: string
}

export type EvalTask = "extract.chart.series" | "extract.check.second" | "extract.table.cells"

export interface RouteEstimate {
  readonly model: string
  readonly provider: string
  readonly tableVersion: string
  readonly costCeilingUsd: number
  // true when the route table has no rule for the task and costCeilingUsd is borrowed from a neighbouring task
  readonly proxy: boolean
}

export type RouteLookup = (task: EvalTask) => RouteEstimate

export interface PlanSummary {
  readonly callCount: number
  readonly estimateUsd: number
  readonly lines: readonly string[]
}

function readValue(argv: readonly string[], flag: string): string {
  const idx = argv.indexOf(flag)
  const value = idx === -1 ? undefined : argv[idx + 1]
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing required flag ${flag} <value>`)
  }
  return value
}

// Canary flag of the chart run: only the first n charts per arm, and no committable summary.
export function parseLimit(argv: readonly string[]): number | undefined {
  if (!argv.includes("--limit")) {
    return undefined
  }
  const limit = Number(readValue(argv, "--limit"))
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("--limit must be a positive integer")
  }
  return limit
}

// Rescores a logged run: answers come from this p2-calls.jsonl, never from a model.
export function parseReplayFlag(argv: readonly string[]): string | undefined {
  return argv.includes("--replay") ? readValue(argv, "--replay") : undefined
}

export function parseRunFlags(argv: readonly string[], today: Date = new Date()): RunFlags {
  const paid = parsePaidCliFlags(argv)
  return {
    gold: readValue(argv, "--gold"),
    pdfs: readValue(argv, "--pdfs"),
    out: readValue(argv, "--out"),
    ...paid,
    dryRun: argv.includes("--dry-run"),
    date: today.toISOString().slice(0, 10),
  }
}

export function plannedCall(route: RouteEstimate, task: EvalTask, caseId: string): PlannedCall {
  return { task, provider: route.provider, model: route.model, caseId, priceCeilingUsd: route.costCeilingUsd, maxRetries: 0 }
}

export function describePlan(calls: readonly PlannedCall[]): PlanSummary {
  const groups = new Map<string, { count: number; usd: number }>()
  for (const c of calls) {
    const key = `${c.task} | ${c.provider}/${c.model}`
    const g = groups.get(key) ?? { count: 0, usd: 0 }
    g.count += 1
    g.usd += c.priceCeilingUsd
    groups.set(key, g)
  }
  return {
    callCount: calls.length,
    estimateUsd: calls.reduce((s, c) => s + c.priceCeilingUsd, 0),
    lines: [...groups].map(([key, g]) => `  - ${key}: ${String(g.count)} call(s), up to $${g.usd.toFixed(4)}`),
  }
}

export function proxyNotices(route: RouteLookup, tasks: readonly EvalTask[]): string[] {
  return tasks.filter((t) => route(t).proxy).map((t) => `  ! no route for ${t}: estimate borrows a neighbouring task's ceiling; a real run is refused until a route exists`)
}

export function assertRealRoute(route: RouteEstimate, task: EvalTask): void {
  if (route.proxy) {
    throw new Error(`The route table has no route for ${task}; add a candidate row (W06) before a paid run`)
  }
}

// ponytail: sequential file append per call; a crash mid-run keeps every completed call
export function logChartCalls(inner: ChartModelCaller, file: string): ChartModelCaller {
  mkdirSync(path.dirname(file), { recursive: true })
  return {
    async call(req: ChartModelCallRequest) {
      const res = await inner.call(req)
      appendFileSync(file, `${JSON.stringify({ method: req.method, task: req.task, chartId: req.chartId, response: res })}\n`)
      return res
    },
  }
}

export function logTableCalls(inner: TableModelCaller, file: string): TableModelCaller {
  mkdirSync(path.dirname(file), { recursive: true })
  return {
    async call(req) {
      const res = await inner.call(req)
      appendFileSync(file, `${JSON.stringify({ method: req.method, tableId: req.tableId, response: res })}\n`)
      return res
    },
  }
}

// M5's base read is the same request as M2's; the second arm gets the first arm's answer instead of a second paid call.
export function shareIdenticalReads(inner: ChartModelCaller): ChartModelCaller {
  const reads = new Map<string, Promise<ChartModelCallResponse>>()
  return {
    call(req) {
      const key = JSON.stringify([req.task, req.method, req.chartId, req.prompt, req.imageDataUrl ?? null])
      const hit = reads.get(key)
      if (hit) {
        return hit
      }
      const read = inner.call(req)
      reads.set(key, read)
      read.catch(() => reads.delete(key))
      return read
    },
  }
}

export function guardChartCaller(
  inner: ChartModelCaller,
  guard: PaidPreflightGuard,
  plan: (req: ChartModelCallRequest) => PlannedCall,
): ChartModelCaller {
  return {
    call: (req) => guard.execute(plan(req), async () => {
      const value = await inner.call(req)
      return { value, actualCostUsd: value.costUsd }
    }),
  }
}

export function guardTableCaller(
  inner: TableModelCaller,
  guard: PaidPreflightGuard,
  plan: (method: string, tableId: string) => PlannedCall,
): TableModelCaller {
  return {
    call: (req) => guard.execute(plan(req.method, req.tableId), async () => {
      const value = await inner.call(req)
      return { value, actualCostUsd: value.costUsd }
    }),
  }
}
