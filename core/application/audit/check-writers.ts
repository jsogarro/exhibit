import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

export interface AuditWriterViolation {
  readonly file: string
  readonly line: number
  readonly snippet: string
}

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"])
const WRITE_RE = /\b(insert\s+(?:or\s+\w+\s+)?into|update|delete\s+from|replace\s+into)\s+["'`]?audit_prune_mark\b/i
const INITIAL_ZERO_INSERT_RE =
  /\binsert\s+(?:or\s+ignore\s+)?into\s+["'`]?audit_prune_mark["'`]?\s*\(\s*workspace_id\s*,\s*before_seq\s*\)\s*values\s*\(\s*\?\s*,\s*0\s*\)/i

const RETENTION_SWEEP_FILES = new Set([
  "core/adapters/catalog-sqlite/retention.ts",
  "core/application/retention/sweep.ts",
])

const FIRST_START_FILES = new Set([
  "core/adapters/catalog-sqlite/store.ts",
  "core/application/workspace/first-start.ts",
])

function walkCoreFiles(rootDir: string, relDir = "core"): string[] {
  const full = path.join(rootDir, relDir)
  if (!existsSync(full)) {
    return []
  }
  const files: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...walkCoreFiles(rootDir, rel))
    } else if (SOURCE_EXTS.has(path.extname(entry.name))) {
      files.push(rel)
    }
  }
  return files.toSorted()
}

function scanFileLines(rel: string, content: string): AuditWriterViolation[] {
  const violations: AuditWriterViolation[] = []
  const lines = content.split(/\r?\n/)
  const allowInitialZero = FIRST_START_FILES.has(rel)
  for (let i = 0; i < lines.length; i += 1) {
    if (!WRITE_RE.test(lines[i])) {
      continue
    }
    const windowText = lines.slice(i, Math.min(lines.length, i + 3)).join(" ")
    if (allowInitialZero && INITIAL_ZERO_INSERT_RE.test(windowText)) {
      continue
    }
    violations.push({ file: rel, line: i + 1, snippet: lines[i].trim() })
  }
  return violations
}

export function scanAuditPruneMarkWriters(rootDir: string): AuditWriterViolation[] {
  const violations: AuditWriterViolation[] = []
  for (const rel of walkCoreFiles(rootDir)) {
    if (RETENTION_SWEEP_FILES.has(rel)) {
      continue
    }
    const content = readFileSync(path.join(rootDir, rel), "utf8")
    violations.push(...scanFileLines(rel, content))
  }
  return violations
}
