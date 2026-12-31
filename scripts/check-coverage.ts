import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export interface CoverageFloor {
  readonly lines: number
  readonly branches: number
}

export interface CoverageCheckOptions {
  readonly rootDir: string
  readonly baseRef?: string
  readonly baseFloor?: CoverageFloor | null
}

export interface CoverageCheckResult {
  readonly ok: boolean
  readonly linesPct: number
  readonly branchesPct: number
  readonly errors: readonly string[]
}

const HARD_FLOOR = 90

interface IstanbulFileEntry {
  readonly statementMap?: Record<string, { readonly start: { readonly line: number } }>
  readonly s?: Record<string, number>
  readonly b?: Record<string, readonly number[]>
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

function isTargetSource(rootDir: string, filePath: string): boolean {
  const absRoot = toPosix(path.resolve(rootDir))
  const absFile = toPosix(path.resolve(filePath))
  const rel = absFile.startsWith(`${absRoot}/`) ? absFile.slice(absRoot.length + 1) : toPosix(filePath)
  return rel.startsWith("core/domain/") || rel.startsWith("core/application/")
}

function readBaseFloor(rootDir: string, baseRef: string): CoverageFloor | null {
  try {
    const raw = execFileSync("git", ["show", `${baseRef}:coverage-floor.json`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    return JSON.parse(raw) as CoverageFloor
  } catch {
    return null
  }
}

function collectCoverageFiles(rootDir: string): string[] {
  const covRoot = path.join(rootDir, "coverage")
  if (!existsSync(covRoot)) {
    return []
  }
  const results: string[] = []
  const topFinal = path.join(covRoot, "coverage-final.json")
  if (existsSync(topFinal)) {
    results.push(topFinal)
  }
  for (const entry of readdirSync(covRoot, { withFileTypes: true })) {
    const candidate = path.join(covRoot, entry.name, "coverage-final.json")
    if (entry.isDirectory() && existsSync(candidate)) {
      results.push(candidate)
    }
  }
  return results.toSorted()
}

function mergeFileLines(
  fileLines: Map<number, number>,
  entry: IstanbulFileEntry,
): void {
  const stmtMap = entry.statementMap ?? {}
  for (const [stmtId, count] of Object.entries(entry.s ?? {})) {
    const loc = stmtMap[stmtId] as { readonly start: { readonly line: number } } | undefined
    if (loc) {
      fileLines.set(loc.start.line, (fileLines.get(loc.start.line) ?? 0) + count)
    }
  }
}

function mergeFileBranches(
  fileBranches: Map<string, number[]>,
  entry: IstanbulFileEntry,
): void {
  for (const [bId, counts] of Object.entries(entry.b ?? {})) {
    const prev = fileBranches.get(bId)
    if (prev) {
      for (let i = 0; i < counts.length; i += 1) {
        prev[i] = (prev[i] ?? 0) + counts[i]
      }
    } else {
      fileBranches.set(bId, [...counts])
    }
  }
}

function sumMapHits(maps: Iterable<Map<number, number>>): number {
  let total = 0
  let covered = 0
  for (const m of maps) {
    for (const hits of m.values()) {
      total += 1
      covered += hits > 0 ? 1 : 0
    }
  }
  return total === 0 ? 100 : (covered / total) * 100
}

function sumBranchHits(maps: Iterable<Map<string, number[]>>): number {
  let total = 0
  let covered = 0
  for (const m of maps) {
    for (const counts of m.values()) {
      total += counts.length
      covered += counts.filter((hits) => hits > 0).length
    }
  }
  return total === 0 ? 100 : (covered / total) * 100
}

function accumulateEntry(
  normKey: string,
  entry: IstanbulFileEntry,
  maps: {
    readonly lines: Map<string, Map<number, number>>
    readonly branches: Map<string, Map<string, number[]>>
  },
): void {
  const fileLines = maps.lines.get(normKey) ?? new Map<number, number>()
  maps.lines.set(normKey, fileLines)
  mergeFileLines(fileLines, entry)

  const fileBranches = maps.branches.get(normKey) ?? new Map<string, number[]>()
  maps.branches.set(normKey, fileBranches)
  mergeFileBranches(fileBranches, entry)
}

function computeTotals(
  rootDir: string,
  coverageFiles: readonly string[],
): { readonly linesPct: number; readonly branchesPct: number } {
  const maps = {
    lines: new Map<string, Map<number, number>>(),
    branches: new Map<string, Map<string, number[]>>(),
  }

  for (const covFile of coverageFiles) {
    const data = JSON.parse(readFileSync(covFile, "utf8")) as Record<string, IstanbulFileEntry>
    for (const [filePath, entry] of Object.entries(data)) {
      if (isTargetSource(rootDir, filePath)) {
        accumulateEntry(toPosix(path.resolve(filePath)), entry, maps)
      }
    }
  }

  return {
    linesPct: sumMapHits(maps.lines.values()),
    branchesPct: sumBranchHits(maps.branches.values()),
  }
}

function checkFloorValidity(
  floor: CoverageFloor,
  baseFloor: CoverageFloor | null,
  errors: string[],
): void {
  if (floor.lines < HARD_FLOOR) {
    errors.push(`coverage-floor.json lines (${String(floor.lines)}) is below required ${String(HARD_FLOOR)}%`)
  }
  if (floor.branches < HARD_FLOOR) {
    errors.push(
      `coverage-floor.json branches (${String(floor.branches)}) is below required ${String(HARD_FLOOR)}%`,
    )
  }
  if (baseFloor && floor.lines < baseFloor.lines) {
    errors.push(
      `coverage-floor.json lines was lowered from ${String(baseFloor.lines)} to ${String(floor.lines)}`,
    )
  }
  if (baseFloor && floor.branches < baseFloor.branches) {
    errors.push(
      `coverage-floor.json branches was lowered from ${String(baseFloor.branches)} to ${String(floor.branches)}`,
    )
  }
}

export function checkCoverage(options: CoverageCheckOptions): CoverageCheckResult {
  const { rootDir } = options
  const errors: string[] = []

  const floorPath = path.join(rootDir, "coverage-floor.json")
  if (!existsSync(floorPath)) {
    return { ok: false, linesPct: 0, branchesPct: 0, errors: ["Missing coverage-floor.json"] }
  }
  const floor = JSON.parse(readFileSync(floorPath, "utf8")) as CoverageFloor

  let baseFloor: CoverageFloor | null = null
  if (options.baseFloor !== undefined) {
    baseFloor = options.baseFloor
  } else if (options.baseRef) {
    baseFloor = readBaseFloor(rootDir, options.baseRef)
  }
  checkFloorValidity(floor, baseFloor, errors)

  const coverageFiles = collectCoverageFiles(rootDir)
  if (coverageFiles.length === 0) {
    errors.push("No coverage/coverage-final.json reports found")
    return { ok: false, linesPct: 0, branchesPct: 0, errors }
  }

  const { linesPct, branchesPct } = computeTotals(rootDir, coverageFiles)
  const minLines = Math.max(HARD_FLOOR, floor.lines)
  const minBranches = Math.max(HARD_FLOOR, floor.branches)

  if (linesPct < minLines) {
    errors.push(
      `core/domain + core/application lines coverage ${linesPct.toFixed(2)}% < ${String(minLines)}%`,
    )
  }
  if (branchesPct < minBranches) {
    errors.push(
      `core/domain + core/application branches coverage ${branchesPct.toFixed(2)}% < ${String(minBranches)}%`,
    )
  }

  return { ok: errors.length === 0, linesPct, branchesPct, errors }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const baseIdx = process.argv.indexOf("--base")
  const baseRef = baseIdx !== -1 && process.argv[baseIdx + 1] ? process.argv[baseIdx + 1] : "oss-v1"
  const result = checkCoverage({ rootDir: process.cwd(), baseRef })
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(err)
    }
    process.exit(1)
  }
  console.log(
    `Coverage OK: lines ${result.linesPct.toFixed(1)}%, branches ${result.branchesPct.toFixed(1)}%`,
  )
}
