import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import type { Hasher } from "../../domain/ids"
import {
  RuleTableValidationError,
  validateRuleTable,
  type RuleTableLoadMode,
  type ValidatedRuleTable,
} from "../../domain/ai/rule-table"
import { TASKS, type Task } from "../../domain/ai/tasks"
import { nodeHasher } from "../hash"

const ROUTE_FILE_RE = /^routes-(\d{4}-\d{2}-\d{2})\.(\d+)\.json$/
const CATALOG_FILE_RE = /^catalog-(\d{4}-\d{2}-\d{2})\.json$/
const PRICES_FILE_RE = /^prices-(\d{4}-\d{2}-\d{2})\.json$/

export interface LoadRuleTableOptions {
  readonly rulesFile?: string
  readonly mode?: RuleTableLoadMode
  readonly hasher?: Hasher
}

function readJsonFile(filePath: string, label: string): unknown {
  if (!existsSync(filePath)) {
    throw new RuleTableValidationError(`Missing ${label} file: ${filePath}`)
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown
  } catch (err) {
    throw new RuleTableValidationError(
      `Malformed JSON in ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

export function findHighestRouteTableFile(routesDir: string): string {
  if (!existsSync(routesDir)) {
    throw new RuleTableValidationError(`Missing routes directory: ${routesDir}`)
  }
  const candidates: { readonly file: string; readonly date: string; readonly rev: number }[] = []
  for (const name of readdirSync(routesDir)) {
    const m = ROUTE_FILE_RE.exec(name)
    if (m) candidates.push({ file: name, date: m[1], rev: Number(m[2]) })
  }
  if (candidates.length === 0) {
    throw new RuleTableValidationError(`No routes-<date>.<n>.json file found in ${routesDir}`)
  }
  const sorted = candidates.toSorted((a, b) => (a.date === b.date ? b.rev - a.rev : b.date.localeCompare(a.date)))
  return path.join(routesDir, sorted[0].file)
}

function findLatestDatedFile(dir: string, pattern: RegExp, label: string): string {
  if (!existsSync(dir)) {
    throw new RuleTableValidationError(`Missing directory for ${label}: ${dir}`)
  }
  const matches: { readonly file: string; readonly date: string }[] = []
  for (const name of readdirSync(dir)) {
    const m = pattern.exec(name)
    if (m) matches.push({ file: name, date: m[1] })
  }
  if (matches.length === 0) {
    throw new RuleTableValidationError(`No ${label} file found in ${dir}`)
  }
  const sorted = matches.toSorted((a, b) => b.date.localeCompare(a.date))
  return path.join(dir, sorted[0].file)
}

function extractSafeRunId(row: unknown): string | null {
  if (!row || typeof row !== "object" || !("gate" in row)) return null
  const gate = (row as { readonly gate?: unknown }).gate
  if (!gate || typeof gate !== "object" || !("run" in gate)) return null
  const runId = (gate as { readonly run?: unknown }).run
  return typeof runId === "string" && runId.length > 0 && !/[/\\]|\.\./.test(runId) ? runId : null
}

function loadRunSummariesForTable(rawTable: unknown, runsDir: string): Readonly<Record<string, unknown>> {
  const summaries: Record<string, unknown> = {}
  const rules = rawTable && typeof rawTable === "object" && "rules" in rawTable ? (rawTable as { readonly rules?: unknown }).rules : null
  if (!Array.isArray(rules)) return summaries
  for (const row of rules) {
    const runId = extractSafeRunId(row)
    if (!runId) continue
    const summaryPath = path.join(runsDir, `${runId}.json`)
    if (existsSync(summaryPath)) {
      summaries[runId] = readJsonFile(summaryPath, `eval run summary "${runId}"`)
    }
  }
  return summaries
}

export function loadRuleTableFromFs(
  configDir: string,
  runsDir: string = path.resolve(configDir, "..", "eval", "runs"),
  options: LoadRuleTableOptions = {},
): ValidatedRuleTable {
  const rulesFilePath = options.rulesFile
    ? path.resolve(/*turbopackIgnore: true*/ options.rulesFile)
    : findHighestRouteTableFile(path.join(configDir, "routes"))

  const rawTable = readJsonFile(rulesFilePath, "rule table")
  const tableObj = rawTable && typeof rawTable === "object" ? (rawTable as Record<string, unknown>) : {}
  const stageMap = readJsonFile(path.join(configDir, "stage-map.json"), "stage map")

  const catalogFile =
    typeof tableObj.catalogFile === "string"
      ? path.join(configDir, "models", tableObj.catalogFile)
      : findLatestDatedFile(path.join(configDir, "models"), CATALOG_FILE_RE, "model catalog")
  const catalog = readJsonFile(catalogFile, "model catalog")

  const pricesFile =
    typeof tableObj.pricesFile === "string"
      ? path.join(configDir, tableObj.pricesFile)
      : findLatestDatedFile(configDir, PRICES_FILE_RE, "price table")
  const prices = readJsonFile(pricesFile, "price table")

  return validateRuleTable({
    rawTable, catalog, prices, stageMap,
    runSummaries: loadRunSummariesForTable(rawTable, runsDir),
    hasher: options.hasher ?? nodeHasher,
    mode: options.mode ?? "runtime",
  })
}

function defaultStageEntry(task: Task) {
  if (task.startsWith("extract.")) return { stage: "extraction" as const }
  if (task.startsWith("answer.")) return { stage: "answer" as const }
  if (task.startsWith("dashboard.") || task === "report.compose") return { stage: "compose" as const }
  return { stage: "exempt" as const, reason: "exempt" }
}

export function resolveRuntimeRuleTable(params: {
  readonly configDir?: string
  readonly rulesFile?: string
  readonly hasher: Hasher
}): ValidatedRuleTable {
  const explicit = params.configDir !== undefined || params.rulesFile !== undefined
  const configDir = params.configDir ?? path.join(process.cwd(), "config")
  if (!explicit && !existsSync(path.join(configDir, "routes"))) {
    const stageMap = Object.fromEntries(TASKS.map((t) => [t, defaultStageEntry(t)]))
    return validateRuleTable({
      rawTable: { schemaVersion: "cs.routes/1", date: "2026-12-24", rules: [] },
      catalog: { date: "2026-12-24", models: [{ id: "local/empty", providers: ["local"], capabilities: [], contextLength: 1024, zdr: true, local: true }] },
      prices: { date: "2026-12-24", models: {} },
      stageMap,
      runSummaries: {},
      hasher: params.hasher,
      mode: "runtime",
    })
  }
  return loadRuleTableFromFs(configDir, path.resolve(configDir, "..", "eval", "runs"), {
    rulesFile: params.rulesFile,
    hasher: params.hasher,
    mode: "runtime",
  })
}
