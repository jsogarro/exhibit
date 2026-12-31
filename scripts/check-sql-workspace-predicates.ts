import { readdirSync, readFileSync, statSync } from "node:fs"
import * as path from "node:path"

import { parseSqlTablesAndFks } from "../core/application/deletion/inventory"

export interface SqlPredicateViolation {
  readonly file: string
  readonly line: number
  readonly table: string
  readonly snippet: string
}

let cachedTenantTables: ReadonlySet<string> | null = null

export function getTenantTables(repoRoot = process.cwd()): ReadonlySet<string> {
  if (cachedTenantTables) return cachedTenantTables
  const sql = readFileSync(path.join(repoRoot, "migrations", "0001_init.sql"), "utf8")
  const parsed = parseSqlTablesAndFks(sql)
  const out = new Set<string>()
  for (const t of parsed) {
    if (t.columns.includes("workspace_id")) {
      out.add(t.name)
    }
  }
  cachedTenantTables = out
  return out
}

function collectTsFiles(dir: string, acc: string[]): void {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      collectTsFiles(full, acc)
    } else if (entry.endsWith(".ts") && !entry.endsWith(".spec.ts") && !entry.endsWith(".d.ts")) {
      acc.push(full)
    }
  }
}

interface ExtractedSql {
  readonly sql: string
  readonly line: number
}

function extractPrepareSqlLiterals(source: string): readonly ExtractedSql[] {
  const results: ExtractedSql[] = []
  const re = /\.prepare\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/gs
  for (const m of source.matchAll(re)) {
    const raw = m[1] || m[2] || m[3] || ""
    const prefix = source.slice(0, m.index)
    const line = prefix.split("\n").length
    results.push({ sql: raw, line })
  }
  return results
}

function findTenantTablesInDml(sql: string, tenantTables: ReadonlySet<string>): readonly string[] {
  const normalized = sql.replace(/\s+/g, " ").trim()
  const lower = normalized.toLowerCase()
  if (
    !lower.startsWith("select ") &&
    !lower.startsWith("update ") &&
    !lower.startsWith("delete ") &&
    !lower.startsWith("with ")
  ) {
    return []
  }

  const found = new Set<string>()
  const patterns = [
    /\bfrom\s+([a-z_][a-z0-9_]*)\b/gi,
    /\bjoin\s+([a-z_][a-z0-9_]*)\b/gi,
    /\bupdate\s+(?:or\s+\w+\s+)?([a-z_][a-z0-9_]*)\b/gi,
    /\bdelete\s+from\s+([a-z_][a-z0-9_]*)\b/gi,
  ]
  for (const pat of patterns) {
    for (const m of lower.matchAll(pat)) {
      const tbl = m[1]
      if (tenantTables.has(tbl)) found.add(tbl)
    }
  }
  return Array.from(found)
}

function hasWorkspacePredicate(sql: string): boolean {
  const lower = sql.toLowerCase()
  // Must appear in a predicate/filter/join context (where ... workspace_id, on ... workspace_id, group by workspace_id)
  return /\b(?:where|and|on)\b[\s\S]*?\bworkspace_id\b/i.test(lower) || /\bworkspace_id\s*=/.test(lower)
}

// Worker-global maintenance queries that intentionally scan across all workspaces on this node
const GLOBAL_WORKER_EXEMPT_PATTERNS: readonly RegExp[] = [
  /from\s+job\s+where\s+(?:state\s*=|type\s*=|id\s*=)/i,
  /from\s+job\s+j\s+where\s+j\.state\s+in/i,
  /update\s+job\s+set\s+(?:state|lease_expires_at)\s*=/i,
  /from\s+job_event\s+where\s+job_id\s*=/i,
  /from\s+tombstone\s+t\s+where\s+t\.compaction/i,
  /from\s+tombstone\s+(?:order\s+by|where\s+id\s*=)/i,
  /from\s+tombstone_blob\b/i,
  /from\s+document\s+where\s+deleted_at\s+is\s+not\s+null/i,
  /from\s+document_version\s+where\s+\$\{clauses/i,
  /from\s+inbox_item\s+where\s+(?:state\s+in|reserved_bytes|.*expires_at)/i,
  /from\s+usage_reservation\s+where\s+state\s*=\s*'held'\s+and\s+expires_at/i,
  /update\s+usage_reservation\s+set\s+state\s*=\s*'released'\s+where\s+state\s*=\s*'held'/i,
  /delete\s+from\s+usage_reservation\s+where\s+state\s+in/i,
  /delete\s+from\s+usage_ledger\s+where\s+created_at\s*</i,
  /delete\s+from\s+idempotency_key\s+where\s+expires_at/i,
  /from\s+audit_event\s+group\s+by\s+workspace_id/i,
  /from\s+schedule\s+where\s+enabled\s*=\s*1/i,
  /from\s+blob\s+(?:b\s+where\s+not\s+exists|b\s+join\s*\(|where\s+sha256\s+in|where\s+\$\{notRefSql\})/i,
  /from\s+lease\b/i,
  /update\s+lease\b/i,
  /delete\s+from\s+lease\b/i,
  /from\s+document_version\s+dv\s+join\s+document\s+d/i,
]

function isGlobalWorkerExempt(filePath: string, sql: string): boolean {
  const normFile = filePath.replaceAll("\\", "/")
  // Never exempt planted/test or route/request-scoped files
  if (
    !normFile.includes("core/adapters/") &&
    !normFile.includes("core/application/") &&
    !normFile.endsWith("core/compose.ts")
  ) {
    return false
  }
  const normalized = sql.replace(/\s+/g, " ").trim()
  return GLOBAL_WORKER_EXEMPT_PATTERNS.some((p) => p.test(normalized))
}

export function checkSqlSourceText(
  filePath: string,
  source: string,
  repoRoot = process.cwd(),
): readonly SqlPredicateViolation[] {
  const tenantTables = getTenantTables(repoRoot)
  const violations: SqlPredicateViolation[] = []
  for (const item of extractPrepareSqlLiterals(source)) {
    const tables = findTenantTablesInDml(item.sql, tenantTables)
    if (tables.length === 0) continue
    if (hasWorkspacePredicate(item.sql)) continue
    if (isGlobalWorkerExempt(filePath, item.sql)) continue
    violations.push({
      file: filePath,
      line: item.line,
      table: tables[0],
      snippet: item.sql.replace(/\s+/g, " ").trim().slice(0, 120),
    })
  }
  return violations
}

export function checkSqlWorkspacePredicates(repoRoot: string): readonly SqlPredicateViolation[] {
  const files: string[] = []
  collectTsFiles(path.join(repoRoot, "core", "adapters"), files)
  collectTsFiles(path.join(repoRoot, "core", "application"), files)
  files.push(path.join(repoRoot, "core", "compose.ts"))

  const violations: SqlPredicateViolation[] = []
  for (const full of files) {
    const rel = path.relative(repoRoot, full)
    if (
      rel.includes("vacuum-worker.ts") ||
      rel.includes("catalog-sqlite/prepare.ts") ||
      rel.includes("catalog-sqlite/files.ts") ||
      rel.includes("search-sqlite/") ||
      rel.includes("embed-cache/")
    ) {
      continue
    }
    const source = readFileSync(full, "utf8")
    violations.push(...checkSqlSourceText(rel, source, repoRoot))
  }
  return violations
}
