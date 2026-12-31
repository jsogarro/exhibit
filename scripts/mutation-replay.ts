import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export type MutationRunner = "vitest" | "playwright"

export interface MutationRow {
  readonly id: string
  readonly file: string
  readonly find: string
  readonly replace: string
  readonly mustFail: readonly string[]
  readonly testFile?: string
  readonly runner?: MutationRunner
  readonly playwrightProject?: string
}

export interface MutationReplayOptions {
  readonly maxPlaywrightRows?: number
}

export interface MutationReplayResult {
  readonly ok: boolean
  readonly passed: readonly string[]
  readonly errors: readonly string[]
}

const DEFAULT_MAX_PLAYWRIGHT_ROWS = 2
const W35_MAX_PLAYWRIGHT_ROWS = 5
const SYMLINK_ENTRIES = new Set(["node_modules", ".next", ".git"])
const SKIP_ENTRIES = new Set(["reports", "coverage", "test-results", "playwright-report", "data", "backups"])

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function deriveRunner(testFile: string | undefined): MutationRunner {
  return testFile?.startsWith("tests/ui/browser/") ? "playwright" : "vitest"
}

function needsNextRebuild(mutatedFile: string): boolean {
  return (
    mutatedFile.startsWith("app/") ||
    mutatedFile.startsWith("ui/") ||
    mutatedFile.startsWith("http/") ||
    mutatedFile.startsWith("core/") ||
    mutatedFile === "proxy.ts" ||
    mutatedFile === "next.config.mjs" ||
    mutatedFile === "tailwind.config.ts"
  )
}

const VOLATILE_NODE_MODULES_DIRS = new Set([".vitest-cache", ".vite", ".vite-temp", ".cache"])

function cloneNodeModules(src: string, dest: string): void {
  const realSrc = realpathSync(src)
  const entries = readdirSync(realSrc).filter((name) => !VOLATILE_NODE_MODULES_DIRS.has(name))
  mkdirSync(dest, { recursive: true })
  if (entries.length === 0) return
  const entryPaths = entries.map((name) => path.join(realSrc, name))
  if (process.platform === "darwin" && spawnSync("cp", ["-cR", ...entryPaths, dest], { stdio: "ignore" }).status === 0) return
  if (process.platform === "linux" && spawnSync("cp", ["-a", "--reflink=auto", ...entryPaths, dest], { stdio: "ignore" }).status === 0) return
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  for (const name of entries) cpSync(path.join(realSrc, name), path.join(dest, name), { recursive: true, verbatimSymlinks: true })
}

function copyScratchEntry(opts: { readonly rootDir: string; readonly scratch: string; readonly name: string; readonly forNextRebuild: boolean }): void {
  const src = path.join(opts.rootDir, opts.name)
  const dst = path.join(opts.scratch, opts.name)
  if (opts.forNextRebuild && opts.name === "node_modules") cloneNodeModules(src, dst)
  else if (SYMLINK_ENTRIES.has(opts.name)) symlinkSync(src, dst)
  else cpSync(src, dst, { recursive: true })
}

function createScratchRepo(rootDir: string, forNextRebuild: boolean): string {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "exhibit-mut-"))
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_ENTRIES.has(entry.name) || (forNextRebuild && entry.name === ".next")) continue
    copyScratchEntry({ rootDir, scratch, name: entry.name, forNextRebuild })
  }
  return scratch
}

function inferProject(testFile: string | undefined): string {
  if (!testFile) return "unit"
  if (testFile.startsWith("tests/unit/ui/")) return "ui"
  if (testFile.startsWith("tests/contract/")) return "contract"
  if (testFile.startsWith("tests/integration/")) return "integration"
  if (testFile.startsWith("tests/api-e2e/")) return "api-e2e"
  return "unit"
}

function checkVitestMutantTitle(opts: { readonly scratch: string; readonly vitestBin: string; readonly row: MutationRow; readonly title: string }): string | null {
  const { scratch, vitestBin, row, title } = opts
  const reportFile = path.join(scratch, "mut-report.json")
  const args = ["run", "--project", inferProject(row.testFile), "-t", escapeRegex(title), "--reporter=json", `--outputFile=${reportFile}`]
  if (row.testFile) args.push(row.testFile)
  const res = spawnSync(vitestBin, args, { cwd: scratch, encoding: "utf8" })
  if (!existsSync(reportFile)) {
    return res.status === 0 ? `[${row.id}] test "${title}" survived (exit 0 without report)` : null
  }
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as { readonly numTotalTests?: number; readonly numFailedTests?: number; readonly numFailedTestSuites?: number }
  const ran = report.numTotalTests ?? 0
  const failed = (report.numFailedTests ?? 0) + (report.numFailedTestSuites ?? 0)
  if (ran === 0 && failed === 0) return `[${row.id}] test "${title}" matched 0 tests`
  return failed === 0 ? `[${row.id}] mutant survived: "${title}" passed` : null
}

interface PlaywrightJsonSuite {
  readonly specs?: readonly { readonly tests?: readonly { readonly status?: string; readonly results?: readonly { readonly status?: string }[] }[] }[]
  readonly suites?: readonly PlaywrightJsonSuite[]
}

function countSpecTests(specs: PlaywrightJsonSuite["specs"]): { readonly ran: number; readonly failed: number } {
  let ran = 0
  let failed = 0
  for (const spec of specs ?? []) {
    for (const test of spec.tests ?? []) {
      const lastStatus = test.results?.[test.results.length - 1]?.status ?? test.status
      ran += 1
      if (lastStatus !== "passed" && lastStatus !== "expected") failed += 1
    }
  }
  return { ran, failed }
}

function countPlaywrightResults(suites: readonly PlaywrightJsonSuite[] | undefined): { readonly ran: number; readonly failed: number } {
  let ran = 0
  let failed = 0
  for (const suite of suites ?? []) {
    const own = countSpecTests(suite.specs)
    const sub = countPlaywrightResults(suite.suites)
    ran += own.ran + sub.ran
    failed += own.failed + sub.failed
  }
  return { ran, failed }
}

function checkPlaywrightMutantTitle(opts: { readonly scratch: string; readonly playwrightBin: string; readonly row: MutationRow; readonly title: string }): string | null {
  const { scratch, playwrightBin, row, title } = opts
  const args = ["test", "-c", "playwright.ui.config.ts", `--project=${row.playwrightProject ?? "desktop-light"}`, "-g", escapeRegex(title)]
  if (row.testFile) args.push(row.testFile)
  const res = spawnSync(playwrightBin, args, { cwd: scratch, encoding: "utf8", env: { ...process.env, CI: "1" } })
  const reportFile = path.join(scratch, "reports/playwright-ui.json")
  if (!existsSync(reportFile)) {
    return res.status === 0 ? `[${row.id}] playwright test "${title}" survived (exit 0 without report)` : null
  }
  const report = JSON.parse(readFileSync(reportFile, "utf8")) as { readonly suites?: readonly PlaywrightJsonSuite[] }
  const { ran, failed } = countPlaywrightResults(report.suites)
  if (ran === 0) return `[${row.id}] playwright test "${title}" matched 0 tests`
  return failed === 0 ? `[${row.id}] mutant survived: "${title}" passed` : null
}

function runMutationRow(rootDir: string, row: MutationRow): string | null {
  const runner = deriveRunner(row.testFile)
  if (row.runner && row.runner !== runner) {
    return `[${row.id}] declared runner "${row.runner}" does not match derived runner "${runner}" for ${row.testFile ?? "(none)"}`
  }
  const sourceTargetPath = path.join(rootDir, row.file)
  if (!existsSync(sourceTargetPath)) return `[${row.id}] target file not found: ${row.file}`
  const original = readFileSync(sourceTargetPath, "utf8")
  if (!original.includes(row.find)) return `[${row.id}] find string matched nothing in ${row.file}`

  const rebuild = runner === "playwright" && needsNextRebuild(row.file)
  const scratch = createScratchRepo(rootDir, rebuild)
  try {
    const targetPath = path.join(scratch, row.file)
    writeFileSync(targetPath, original.replace(row.find, row.replace), "utf8")

    if (rebuild) {
      const nextBin = path.join(rootDir, "node_modules", ".bin", "next")
      const buildRes = spawnSync(nextBin, ["build"], { cwd: scratch, encoding: "utf8", env: { ...process.env, NODE_ENV: "production" } })
      if (buildRes.status !== 0) return null
    }

    const vitestBin = path.join(rootDir, "node_modules", ".bin", "vitest")
    const playwrightBin = path.join(rootDir, "node_modules", ".bin", "playwright")
    for (const title of row.mustFail) {
      const err =
        runner === "playwright"
          ? checkPlaywrightMutantTitle({ scratch, playwrightBin, row, title })
          : checkVitestMutantTitle({ scratch, vitestBin, row, title })
      if (err) return err
    }
    return null
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function replayMutations(rootDir: string, rows: readonly MutationRow[], options: MutationReplayOptions = {}): MutationReplayResult {
  const maxPlaywright = options.maxPlaywrightRows ?? DEFAULT_MAX_PLAYWRIGHT_ROWS
  const playwrightCount = rows.filter((row) => deriveRunner(row.testFile) === "playwright").length
  if (playwrightCount > maxPlaywright) {
    return { ok: false, passed: [], errors: [`Playwright mutation row cap exceeded: ${String(playwrightCount)} > ${String(maxPlaywright)}`] }
  }
  const passed: string[] = []
  const errors: string[] = []
  for (const row of rows) {
    const err = runMutationRow(rootDir, row)
    if (err) errors.push(err)
    else passed.push(row.id)
  }
  return { ok: errors.length === 0, passed, errors }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const files = process.argv.slice(2).filter((arg) => !arg.startsWith("-"))
  if (files.length === 0) {
    console.error("Usage: tsx scripts/mutation-replay.ts <mutation-file.json> [...]")
    process.exit(1)
  }
  const passed: string[] = []
  const errors: string[] = []
  for (const file of files) {
    const absFile = path.resolve(file)
    const parsed = JSON.parse(readFileSync(absFile, "utf8")) as MutationRow[]
    const maxPlaywrightRows = path.basename(absFile) === "w35.json" ? W35_MAX_PLAYWRIGHT_ROWS : DEFAULT_MAX_PLAYWRIGHT_ROWS
    const result = replayMutations(process.cwd(), parsed, { maxPlaywrightRows })
    passed.push(...result.passed)
    errors.push(...result.errors)
  }
  for (const id of passed) console.log(`KILLED: ${id}`)
  if (errors.length > 0) {
    for (const err of errors) console.error(`SURVIVED/ERROR: ${err}`)
    process.exit(1)
  }
  console.log(`All ${String(passed.length)} mutants killed.`)
}
