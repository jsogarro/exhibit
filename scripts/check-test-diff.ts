import { execFileSync } from "node:child_process"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export interface DiffEntry {
  readonly status: string
  readonly path: string
}

export interface TestDiffResult {
  readonly ok: boolean
  readonly productionPaths: readonly string[]
  readonly testPaths: readonly string[]
  readonly message: string
}

const CONFIG_EXACT = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.typecheck.json",
  "eslint.config.mjs",
  "vitest.config.ts",
  "playwright.config.ts",
  "playwright.ui.config.ts",
  "next.config.mjs",
  "tailwind.config.ts",
  "postcss.config.js",
  "criteria.milestones.json",
  "coverage-floor.json",
  ".env.example",
  ".gitignore",
  ".nvmrc",
  "sample-corpus/manifest.json",
])

const DOC_EXACT = new Set([
  "README.md",
  "LICENSE",
  "NOTICE",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "CHANGELOG.md",
])

const GENERATED_EXACT = new Set([
  "THIRD_PARTY_LICENSES",
  "tests/contract/openapi.snapshot.json",
  "migrations/schema.snapshot.sql",
  "migrations/frozen.json",
])

function isTestPath(filePath: string): boolean {
  return (
    filePath.startsWith("tests/") || /\.(spec|test|contract)\.(ts|tsx|js|jsx|mjs)$/.test(filePath)
  )
}

function isNamedException(entry: DiffEntry): boolean {
  if (entry.status.startsWith("D")) {
    return true
  }
  const p = entry.path
  if (CONFIG_EXACT.has(p) || DOC_EXACT.has(p) || GENERATED_EXACT.has(p) || p.endsWith(".md")) {
    return true
  }
  return (
    p.startsWith(".github/workflows/") ||
    p.startsWith("release/") ||
    (p.startsWith("config/") && p.endsWith(".json"))
  )
}

export function evaluateTestDiff(entries: readonly DiffEntry[]): TestDiffResult {
  const testPaths: string[] = []
  const productionPaths: string[] = []

  for (const entry of entries) {
    if (entry.status.startsWith("D")) {
      continue
    }
    if (isTestPath(entry.path)) {
      testPaths.push(entry.path)
    } else if (!isNamedException(entry)) {
      productionPaths.push(entry.path)
    }
  }

  if (productionPaths.length > 0 && testPaths.length === 0) {
    return {
      ok: false,
      productionPaths,
      testPaths,
      message: `Production paths changed without a test diff:\n${productionPaths.map((p) => `  - ${p}`).join("\n")}`,
    }
  }

  return {
    ok: true,
    productionPaths,
    testPaths,
    message: `OK (${String(productionPaths.length)} production, ${String(testPaths.length)} test paths)`,
  }
}

export function readGitDiffEntries(rootDir: string, baseRef: string): DiffEntry[] {
  const raw = execFileSync("git", ["diff", "--name-status", baseRef], {
    cwd: rootDir,
    encoding: "utf8",
  })
  const entries: DiffEntry[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue
    }
    const parts = line.split("\t")
    const status = parts[0]
    const filePath = status.startsWith("R") || status.startsWith("C") ? parts[2] : parts[1]
    if (filePath) {
      entries.push({ status, path: filePath })
    }
  }
  return entries
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const baseIdx = process.argv.indexOf("--base")
  const baseRef = baseIdx !== -1 && process.argv[baseIdx + 1] ? process.argv[baseIdx + 1] : "oss-v1"
  const entries = readGitDiffEntries(process.cwd(), baseRef)
  const result = evaluateTestDiff(entries)
  if (!result.ok) {
    console.error(result.message)
    process.exit(1)
  }
  console.log(result.message)
}
