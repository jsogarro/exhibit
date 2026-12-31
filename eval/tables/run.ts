import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { createPaidPreflight, type PlannedCall } from "../../scripts/lib/paid-preflight"
import {
  assertRealRoute,
  describePlan,
  guardTableCaller,
  logTableCalls,
  plannedCall,
  type PlanSummary,
  proxyNotices,
  type RouteLookup,
} from "../run-support"
import { runTableHarness } from "./harness"
import { createDoclingMethod, createPopplerGridVlmMethod, createVlmOnlyTableMethod, type DoclingRunner, type TableExtractionInput, type TableModelCaller } from "./methods"
import type { GoldTable } from "./metrics"
import { P2B_MIN_ANNOTATED_TABLES, validateP2bRecord } from "./record"
import { TABLE_METHODS } from "./rule"

const TABLE_TASK = "extract.table.cells"
const PAID_TABLE_METHODS = ["poppler-grid-vlm", "vlm-only"] as const

export class DoclingUnavailableError extends Error {
  constructor() {
    super("P2b needs the Docling arm: install docling locally (see the w10l report); the record check fails without it (V2A-12)")
    this.name = "DoclingUnavailableError"
  }
}

export interface P2bRunOptions {
  readonly gold: readonly GoldTable[]
  readonly inputs: readonly TableExtractionInput[]
  readonly caller: TableModelCaller
  readonly docling: DoclingRunner
  readonly route: RouteLookup
  readonly maxUsd: number
  readonly budget: string
  readonly dryRun: boolean
  readonly date: string
  readonly dataRoot: string
  readonly out: string
  readonly summaryDir: string
  readonly now?: () => Date
  readonly log?: (line: string) => void
}

export interface P2bRunResult {
  readonly plan: PlanSummary & { readonly doclingAvailable: boolean }
  readonly summaryPath: string
}

export function planTableCalls(gold: readonly GoldTable[], route: RouteLookup): PlannedCall[] {
  return gold.flatMap((t) => PAID_TABLE_METHODS.map((m) => plannedCall(route(TABLE_TASK), TABLE_TASK, `${m}:${t.tableId}`)))
}

function buildP2bRecord(options: P2bRunOptions, result: Awaited<ReturnType<typeof runTableHarness>>, now: Date) {
  const { byMethod, pairedDoclingVsTs: paired } = result.summary
  return {
    kind: "p2b" as const,
    generatedAt: now.toISOString(),
    tableIds: options.gold.map((t) => t.tableId),
    methods: Object.fromEntries(
      TABLE_METHODS.map((m) => [m, { tableIds: byMethod[m].tableIds, totalCells: byMethod[m].totalCells, matchedCells: byMethod[m].matchedCells, cellExactMatchWithHeaderBindingPct: byMethod[m].exactMatchPct }]),
    ),
    pairedDoclingVsTs: { wins: paired.wins, losses: paired.losses, ties: paired.ties, wilsonLowerBound: paired.wilsonLowerBound },
    optionalContainer: true,
    verdict: result.decision.selected,
  }
}

export async function runP2b(options: P2bRunOptions): Promise<P2bRunResult> {
  const log = options.log ?? ((line: string) => { console.log(line) })
  const calls = planTableCalls(options.gold, options.route)
  const doclingAvailable = await options.docling.isAvailable()
  const plan = { ...describePlan(calls), doclingAvailable }
  const summaryPath = path.join(options.summaryDir, `p2b-${options.date}.json`)
  if (options.dryRun) {
    log(`[dry-run] P2b: ${String(plan.callCount)} paid calls (docling is local, $0), estimate up to $${plan.estimateUsd.toFixed(4)}; docling available: ${String(doclingAvailable)}`)
    plan.lines.forEach(log)
    proxyNotices(options.route, [TABLE_TASK]).forEach(log)
    return { plan, summaryPath }
  }
  if (!doclingAvailable) {
    throw new DoclingUnavailableError()
  }
  if (options.gold.length < P2B_MIN_ANNOTATED_TABLES) {
    throw new Error(`P2b needs at least ${String(P2B_MIN_ANNOTATED_TABLES)} gold tables (got ${String(options.gold.length)}); a smaller run cannot produce a valid record`)
  }
  assertRealRoute(options.route(TABLE_TASK), TABLE_TASK)

  const guard = createPaidPreflight({ maxUsd: options.maxUsd, budget: options.budget, calls, dataRoot: options.dataRoot, log })
  mkdirSync(options.out, { recursive: true })
  const guarded = logTableCalls(
    guardTableCaller(options.caller, guard, (method, tableId) => plannedCall(options.route(TABLE_TASK), TABLE_TASK, `${method}:${tableId}`)),
    path.join(options.out, "p2b-calls.jsonl"),
  )
  const result = await runTableHarness({
    gold: options.gold,
    inputs: options.inputs,
    methods: {
      "poppler-grid-vlm": createPopplerGridVlmMethod(guarded),
      "vlm-only": createVlmOnlyTableMethod(guarded),
      docling: createDoclingMethod(options.docling),
    },
    optionalContainer: true,
  })

  const record = buildP2bRecord(options, result, (options.now ?? (() => new Date()))())
  const check = validateP2bRecord(record)
  writeFileSync(path.join(options.out, "p2b-record.json"), `${JSON.stringify({ record, spentUsd: guard.getSpentUsd(), validation: check }, null, 2)}\n`)
  if (!check.ok) {
    throw new Error(`P2b record does not validate: ${check.errors.join("; ")}`)
  }
  mkdirSync(options.summaryDir, { recursive: true })
  writeFileSync(summaryPath, `${JSON.stringify(record, null, 2)}\n`)
  return { plan, summaryPath }
}
