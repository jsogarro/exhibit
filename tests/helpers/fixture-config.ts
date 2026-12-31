import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { findHighestRouteTableFile } from "../../core/adapters/rule-table-fs/load"

export interface FixtureConfigOptions {
  readonly fixtureDirs: readonly string[]
  readonly baseConfigDir?: string
  readonly baseRunsDir?: string
}

export interface FixtureConfigHandle {
  readonly rootDir: string
  readonly configDir: string
  readonly runsDir: string
  readonly cleanup: () => void
}

const ROUTE_NAME_RE = /^routes-(\d{4}-\d{2}-\d{2})\.(\d+)\.json$/

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>
}

function nextRouteFilename(currentPath: string): string {
  const m = ROUTE_NAME_RE.exec(path.basename(currentPath))
  return m ? `routes-${m[1]}.${String(Number(m[2]) + 1)}.json` : "routes-2026-12-24.99.json"
}

function readFixtureRules(fixtureDir: string): readonly Record<string, unknown>[] {
  const routeFile = readdirSync(fixtureDir).find((e) => ROUTE_NAME_RE.test(e))
  if (!routeFile) return []
  const fixtureTable = readJson(path.join(fixtureDir, routeFile))
  return Array.isArray(fixtureTable.rules) ? (fixtureTable.rules as Record<string, unknown>[]) : []
}

function appendMissingTaskRows(params: {
  readonly fixtureDir: string
  readonly shippedTasks: ReadonlySet<string>
  readonly target: Record<string, unknown>[]
  readonly runsDir: string
}): void {
  for (const row of readFixtureRules(params.fixtureDir)) {
    const task = typeof row.task === "string" ? row.task : ""
    if (task && !params.shippedTasks.has(task)) params.target.push(row)
  }
  const fixtureRunsDir = path.join(params.fixtureDir, "runs")
  if (existsSync(fixtureRunsDir)) cpSync(fixtureRunsDir, params.runsDir, { recursive: true })
}

export function createFixtureConfigDir(options: FixtureConfigOptions): FixtureConfigHandle {
  const repoRoot = process.cwd()
  const baseConfigDir = options.baseConfigDir ?? path.join(repoRoot, "config")
  const baseRunsDir = options.baseRunsDir ?? path.join(repoRoot, "eval/runs")

  const rootDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-fixture-cfg-"))
  const configDir = path.join(rootDir, "config")
  const runsDir = path.join(rootDir, "eval/runs")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(runsDir, { recursive: true })

  cpSync(baseConfigDir, configDir, { recursive: true })
  if (existsSync(baseRunsDir)) cpSync(baseRunsDir, runsDir, { recursive: true })

  const highestShippedPath = findHighestRouteTableFile(path.join(configDir, "routes"))
  const shippedTable = readJson(highestShippedPath)
  const shippedRules = Array.isArray(shippedTable.rules) ? [...(shippedTable.rules as Record<string, unknown>[])] : []
  const shippedTasks = new Set(shippedRules.map((r) => (typeof r.task === "string" ? r.task : "")).filter(Boolean))

  const mergedRules = [...shippedRules]
  for (const fixtureDir of options.fixtureDirs) {
    appendMissingTaskRows({ fixtureDir, shippedTasks, target: mergedRules, runsDir })
  }

  const mergedFile = path.join(configDir, "routes", nextRouteFilename(highestShippedPath))
  writeFileSync(mergedFile, `${JSON.stringify({ ...shippedTable, rules: mergedRules }, null, 2)}\n`, "utf8")

  return { rootDir, configDir, runsDir, cleanup: () => { rmSync(rootDir, { recursive: true, force: true }) } }
}
