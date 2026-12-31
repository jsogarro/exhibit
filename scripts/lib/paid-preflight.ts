import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

const BUDGET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const USD_SCALE = 1_000_000_000

export interface PlannedCall {
  readonly task: string
  readonly provider: string
  readonly model: string
  readonly caseId: string
  readonly priceCeilingUsd: number
  readonly maxRetries?: number
}

export interface PaidCliFlags { readonly maxUsd: number; readonly budget: string }

export interface PaidPreflightOptions {
  readonly maxUsd: number
  readonly budget: string
  readonly calls: readonly PlannedCall[]
  readonly dataRoot?: string
  readonly log?: (line: string) => void
}

export interface SpendRecord {
  readonly ts: string; readonly budget: string; readonly task: string; readonly provider: string
  readonly model: string; readonly caseId: string; readonly attempt: number; readonly costUsd: number
}

export interface PaidPlanSummary {
  readonly budget: string; readonly spendFile: string; readonly maxUsd: number; readonly priorSpendUsd: number
  readonly callCount: number; readonly basePlannedUsd: number; readonly retryReserveUsd: number
  readonly worstCasePlannedUsd: number; readonly remainingUsd: number
}

export interface PaidExecutionOutcome<T> { readonly value: T; readonly actualCostUsd?: number }

export interface PaidPreflightGuard {
  readonly plan: PaidPlanSummary
  getSpentUsd(): number
  execute<T>(call: PlannedCall, fn: () => Promise<PaidExecutionOutcome<T>>, attempt?: number): Promise<T>
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BudgetExceededError"
  }
}

function toNanoUsd(usd: number): number {
  return Math.round(usd * USD_SCALE)
}

function readFlagValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : undefined
}

export function validateBudgetName(budget: string): string {
  if (!BUDGET_NAME_RE.test(budget)) {
    throw new RangeError(`Invalid --budget name "${budget}" (use [A-Za-z0-9._-], max 64 chars)`)
  }
  return budget
}

export function validateMaxUsd(maxUsd: number): number {
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    throw new RangeError(`--max-usd must be a positive finite number (got ${String(maxUsd)})`)
  }
  return maxUsd
}

export function parsePaidCliFlags(argv: readonly string[]): PaidCliFlags {
  const maxRaw = readFlagValue(argv, "--max-usd")
  if (maxRaw === undefined) throw new Error("Missing required flag --max-usd <amount>")
  const budgetRaw = readFlagValue(argv, "--budget")
  if (budgetRaw === undefined) throw new Error("Missing required flag --budget <name>")
  return { maxUsd: validateMaxUsd(Number(maxRaw)), budget: validateBudgetName(budgetRaw) }
}

export function readPriorSpendUsd(spendFile: string): number {
  if (!existsSync(spendFile)) return 0
  let totalNano = 0
  for (const line of readFileSync(spendFile, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    const rec = JSON.parse(line) as { readonly costUsd?: unknown }
    if (typeof rec.costUsd === "number" && Number.isFinite(rec.costUsd) && rec.costUsd >= 0) {
      totalNano += toNanoUsd(rec.costUsd)
    }
  }
  return totalNano / USD_SCALE
}

function summarizeCalls(calls: readonly PlannedCall[]): {
  readonly baseNano: number; readonly retryNano: number; readonly worstCaseNano: number
  readonly breakdownLines: readonly string[]
} {
  let baseNano = 0; let retryNano = 0
  const byGroup = new Map<string, { count: number; worstNano: number }>()
  for (const call of calls) {
    if (!Number.isFinite(call.priceCeilingUsd) || call.priceCeilingUsd < 0) {
      throw new RangeError(`Invalid priceCeilingUsd for ${call.task}/${call.caseId}`)
    }
    const retries = call.maxRetries ?? 0
    if (!Number.isInteger(retries) || retries < 0) {
      throw new RangeError(`Invalid maxRetries for ${call.task}/${call.caseId}`)
    }
    const callBase = toNanoUsd(call.priceCeilingUsd)
    const callRetry = callBase * retries
    baseNano += callBase; retryNano += callRetry
    const key = `${call.task} | ${call.provider}/${call.model}`
    const prev = byGroup.get(key) ?? { count: 0, worstNano: 0 }
    prev.count += 1; prev.worstNano += callBase + callRetry
    byGroup.set(key, prev)
  }
  const breakdownLines = Array.from(byGroup.entries()).map(
    ([key, g]) => `  - ${key}: ${String(g.count)} call(s), max $${(g.worstNano / USD_SCALE).toFixed(4)}`,
  )
  return { baseNano, retryNano, worstCaseNano: baseNano + retryNano, breakdownLines }
}

function appendSpendRecord(spendFile: string, record: SpendRecord): void {
  mkdirSync(path.dirname(spendFile), { recursive: true })
  appendFileSync(spendFile, `${JSON.stringify(record)}\n`, "utf8")
}

function makeGuard(ctx: {
  readonly plan: PaidPlanSummary
  readonly maxNano: number
  readonly priorNano: number
}): PaidPreflightGuard {
  let spentNano = ctx.priorNano
  const recordSpend = (call: PlannedCall, attempt: number, costUsd: number): void => {
    spentNano += toNanoUsd(costUsd)
    appendSpendRecord(ctx.plan.spendFile, {
      ts: new Date().toISOString(), budget: ctx.plan.budget, task: call.task,
      provider: call.provider, model: call.model, caseId: call.caseId, attempt, costUsd,
    })
  }
  return {
    plan: ctx.plan,
    getSpentUsd: () => spentNano / USD_SCALE,
    execute: async <T>(call: PlannedCall, fn: () => Promise<PaidExecutionOutcome<T>>, attempt = 1): Promise<T> => {
      if (spentNano + toNanoUsd(call.priceCeilingUsd) > ctx.maxNano) {
        throw new BudgetExceededError(
          `Budget "${ctx.plan.budget}" exhausted before ${call.task}/${call.caseId} (attempt ${String(attempt)})`,
        )
      }
      try {
        const outcome = await fn()
        const actual = outcome.actualCostUsd
        const costUsd = actual !== undefined && Number.isFinite(actual) && actual >= 0 ? actual : call.priceCeilingUsd
        recordSpend(call, attempt, costUsd)
        return outcome.value
      } catch (err) {
        recordSpend(call, attempt, call.priceCeilingUsd)
        throw err
      }
    },
  }
}

export function createPaidPreflight(options: PaidPreflightOptions): PaidPreflightGuard {
  const maxUsd = validateMaxUsd(options.maxUsd)
  const budget = validateBudgetName(options.budget)
  const dataRoot = options.dataRoot ?? process.env.CS_DATA_ROOT ?? "./data"
  const log = options.log ?? ((line: string) => { console.log(line) })

  const spendFile = path.join(dataRoot, "spend", `${budget}.jsonl`)
  const priorSpendUsd = readPriorSpendUsd(spendFile)
  const { baseNano, retryNano, worstCaseNano, breakdownLines } = summarizeCalls(options.calls)
  const priorNano = toNanoUsd(priorSpendUsd)
  const maxNano = toNanoUsd(maxUsd)
  const basePlannedUsd = baseNano / USD_SCALE
  const retryReserveUsd = retryNano / USD_SCALE
  const worstCasePlannedUsd = worstCaseNano / USD_SCALE
  const remainingUsd = Math.max(0, (maxNano - priorNano) / USD_SCALE)

  log(
    `[paid-preflight] budget=${budget} calls=${String(options.calls.length)} base=$${basePlannedUsd.toFixed(4)} retries=$${retryReserveUsd.toFixed(4)} worstCase=$${worstCasePlannedUsd.toFixed(4)} prior=$${priorSpendUsd.toFixed(4)} cap=$${maxUsd.toFixed(4)} remaining=$${remainingUsd.toFixed(4)}`,
  )
  for (const line of breakdownLines) log(line)

  const projectedNano = priorNano + worstCaseNano
  if (projectedNano > maxNano) {
    throw new BudgetExceededError(
      `Budget "${budget}" exceeded before first call: prior $${priorSpendUsd.toFixed(4)} + worst-case $${worstCasePlannedUsd.toFixed(4)} > --max-usd $${maxUsd.toFixed(4)}`,
    )
  }

  return makeGuard({
    plan: {
      budget, spendFile, maxUsd, priorSpendUsd, callCount: options.calls.length,
      basePlannedUsd, retryReserveUsd, worstCasePlannedUsd, remainingUsd,
    },
    maxNano,
    priorNano,
  })
}
