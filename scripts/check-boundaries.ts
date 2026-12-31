import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import ts from "typescript"

import { checkServicesType } from "./lib/check-services-type"

export interface BoundaryViolation {
  readonly file: string
  readonly rule: string
  readonly detail: string
}

const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"])
const IGNORED_DIRS = new Set([
  "node_modules", ".next", ".git", "coverage", "reports",
  "data", "backups", "private", "test-results", "playwright-report",
])
const ADAPTERS_PREFIX = "core/adapters/"
const FORBIDDEN_CORE_TARGETS = ["http/", "bench/", "eval/", "scripts/", "app/"]
const FORBIDDEN_UI_TARGETS = ["core/", "http/", "worker/", "mcp/", "cli/", "app/"]
const SQLITE_CTOR_ALLOWED_PREFIXES = [
  "core/adapters/catalog-sqlite/",
  "core/adapters/search-sqlite/",
  "core/adapters/embed-cache/",
  "bench/",
]
const CATALOG_SQLITE_WRITER_ALLOWLIST = new Set([
  "core/adapters/catalog-sqlite/writer.ts",
  "core/adapters/catalog-sqlite/files.ts",
  "core/adapters/catalog-sqlite/vacuum-worker.ts",
])

function walkSourceFiles(rootDir: string, relDir = ""): string[] {
  const fullDir = path.join(rootDir, relDir)
  if (!existsSync(fullDir)) {
    return []
  }
  const files: string[] = []
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (IGNORED_DIRS.has(entry.name) || rel === "tests/fixtures") {
      continue
    }
    if (entry.isDirectory()) {
      files.push(...walkSourceFiles(rootDir, rel))
    } else if (SOURCE_EXTS.has(path.extname(entry.name))) {
      files.push(rel)
    }
  }
  return files.toSorted()
}

function resolveRelativeTarget(fromRel: string, specifier: string): string {
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier))
  return joined.replace(/\.(?:[cm]?[jt]sx?)$/, "")
}

function loadTsconfigPaths(rootDir: string): readonly string[] {
  const tsconfigPath = path.join(rootDir, "tsconfig.json")
  if (!existsSync(tsconfigPath)) {
    return []
  }
  try {
    const parsed = JSON.parse(readFileSync(tsconfigPath, "utf8")) as {
      readonly compilerOptions?: { readonly paths?: Record<string, unknown> }
    }
    return parsed.compilerOptions?.paths ? Object.keys(parsed.compilerOptions.paths) : []
  } catch {
    return []
  }
}

function matchesAlias(spec: string, pathKeys: readonly string[]): boolean {
  if (spec.startsWith("@/") || spec.startsWith("~/")) {
    return true
  }
  return pathKeys.some((k) => (k.endsWith("*") ? spec.startsWith(k.slice(0, -1)) : spec === k))
}

function isForbiddenAdapterConsumer(relFile: string): boolean {
  const isCompose = relFile === "core/compose.ts"
  const inAdapters = relFile.startsWith(ADAPTERS_PREFIX)
  if (relFile.startsWith("core/")) {
    return !isCompose && !inAdapters
  }
  return (
    relFile.startsWith("app/") ||
    relFile.startsWith("cli/") ||
    relFile.startsWith("worker/") ||
    relFile.startsWith("mcp/") ||
    relFile.startsWith("http/")
  )
}

function checkDomainSpec(relFile: string, spec: string, target: string | null): BoundaryViolation | null {
  if (!relFile.startsWith("core/domain/")) {
    return null
  }
  if (target !== null) {
    return target.startsWith("core/domain/")
      ? null
      : { file: relFile, rule: "domain-purity", detail: `core/domain may not import "${spec}" (-> "${target}")` }
  }
  return spec === "zod"
    ? null
    : { file: relFile, rule: "domain-purity", detail: `core/domain may import only "zod", not "${spec}"` }
}

function checkLayerSpecs(relFile: string, spec: string, target: string | null): BoundaryViolation[] {
  const out: BoundaryViolation[] = []
  const isNext = spec === "next" || spec.startsWith("next/")
  const isAdapterImport =
    spec === "better-sqlite3" || target === "core/adapters" || Boolean(target?.startsWith(ADAPTERS_PREFIX))

  if (relFile.startsWith("core/application/") && target?.startsWith(ADAPTERS_PREFIX)) {
    out.push({ file: relFile, rule: "application-no-adapters", detail: `Forbidden adapter import "${spec}"` })
  }
  if (isForbiddenAdapterConsumer(relFile) && isAdapterImport) {
    out.push({ file: relFile, rule: "no-direct-adapters", detail: `Forbidden adapter/sqlite import "${spec}"` })
  }
  if (relFile.startsWith("core/") && (isNext || FORBIDDEN_CORE_TARGETS.some((p) => target?.startsWith(p)))) {
    out.push({ file: relFile, rule: "core-isolation", detail: `core/** may not import "${spec}"` })
  }
  if (relFile.startsWith("http/") && isNext) {
    out.push({ file: relFile, rule: "http-no-next", detail: `http/** may not import "${spec}"` })
  }
  if (relFile.startsWith("ui/") && FORBIDDEN_UI_TARGETS.some((p) => target?.startsWith(p))) {
    out.push({ file: relFile, rule: "ui-isolation", detail: `ui/** may not import "${spec}"` })
  }
  return out
}

function checkGalleryAndOverrideSpecs(
  relFile: string,
  spec: string,
  target: string | null,
): BoundaryViolation[] {
  const out: BoundaryViolation[] = []
  if (relFile.startsWith("app/(gallery)/")) {
    const allowedPkg = spec === "react" || spec === "next" || spec.startsWith("next/")
    const allowedTarget =
      target !== null &&
      (target.startsWith("ui/") || target === "app/_boundary/page-gate" || target.startsWith("app/(gallery)/"))
    if (!allowedPkg && !allowedTarget) {
      out.push({ file: relFile, rule: "gallery-app-imports", detail: `Disallowed import "${spec}"` })
    }
  }
  const isOverride =
    target === "core/compose-overrides" ||
    Boolean(target?.startsWith("core/compose-overrides/")) ||
    Boolean(target?.startsWith("tests/"))
  if (!relFile.startsWith("tests/") && isOverride) {
    out.push({ file: relFile, rule: "compose-overrides-tests-only", detail: `Test-only import "${spec}"` })
  }
  if (relFile !== "ui/shell/AppShell.tsx" && target === "ui/shell/slots") {
    out.push({ file: relFile, rule: "ui-slots-single-importer", detail: `Only AppShell may import slots` })
  }
  return out
}

function checkFileImports(relFile: string, content: string, pathKeys: readonly string[]): BoundaryViolation[] {
  const violations: BoundaryViolation[] = []
  const specifiers = ts.preProcessFile(content, true, true).importedFiles.map((i) => i.fileName)

  for (const spec of specifiers) {
    if (matchesAlias(spec, pathKeys)) {
      violations.push({ file: relFile, rule: "no-alias-imports", detail: `Alias import "${spec}" is forbidden` })
      continue
    }
    const target = spec.startsWith(".") ? resolveRelativeTarget(relFile, spec) : null
    const domainErr = checkDomainSpec(relFile, spec, target)
    if (domainErr) {
      violations.push(domainErr)
    }
    violations.push(...checkLayerSpecs(relFile, spec, target))
    violations.push(...checkGalleryAndOverrideSpecs(relFile, spec, target))
  }
  return violations
}

function hasReadonlyTrueArg(node: ts.NewExpression): boolean {
  const args = node.arguments
  if (!args || args.length < 2) {
    return false
  }
  const second = args[1]
  if (!ts.isObjectLiteralExpression(second)) {
    return false
  }
  return second.properties.some(
    (p) =>
      ts.isPropertyAssignment(p) &&
      ts.isIdentifier(p.name) &&
      p.name.text === "readonly" &&
      p.initializer.kind === ts.SyntaxKind.TrueKeyword,
  )
}

function checkSqliteConstructors(relFile: string, content: string): BoundaryViolation[] {
  if (relFile.startsWith("tests/") || relFile === "scripts/check-node.mjs" || !content.includes("new Database")) {
    return []
  }
  const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.ES2022, true)
  const violations: BoundaryViolation[] = []
  const allowedDir = SQLITE_CTOR_ALLOWED_PREFIXES.some((p) => relFile.startsWith(p))
  const inCatalogSqlite = relFile.startsWith("core/adapters/catalog-sqlite/")

  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Database"
    ) {
      if (!allowedDir) {
        violations.push({
          file: relFile,
          rule: "sqlite-constructor-boundary",
          detail: "new Database( is allowed only in SQLite adapters, vacuum entry, and bench/",
        })
      } else if (
        inCatalogSqlite &&
        !CATALOG_SQLITE_WRITER_ALLOWLIST.has(relFile) &&
        !hasReadonlyTrueArg(node)
      ) {
        violations.push({
          file: relFile,
          rule: "catalog-single-writer",
          detail: "Within catalog-sqlite, only CatalogWriter may open a writable Database connection",
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

export function checkBoundaries(rootDir: string): BoundaryViolation[] {
  const violations: BoundaryViolation[] = []
  const pathKeys = loadTsconfigPaths(rootDir)
  if (pathKeys.length > 0) {
    violations.push({ file: "tsconfig.json", rule: "no-tsconfig-paths", detail: `tsconfig.json must not declare paths (${pathKeys.join(", ")})` })
  }
  const files = walkSourceFiles(rootDir)
  const withServices: string[] = []
  for (const relFile of files) {
    const content = readFileSync(path.join(rootDir, relFile), "utf8")
    violations.push(...checkFileImports(relFile, content, pathKeys))
    violations.push(...checkSqliteConstructors(relFile, content))
    if ((relFile === "core/compose.ts" || relFile.startsWith("core/application/")) && /\bServices\b/.test(content)) {
      withServices.push(relFile)
    }
  }
  violations.push(...checkServicesType(rootDir, withServices))
  return violations
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const rootIdx = process.argv.indexOf("--root")
  const targetRoot = rootIdx !== -1 && process.argv[rootIdx + 1] ? path.resolve(process.argv[rootIdx + 1]) : process.cwd()
  const violations = checkBoundaries(targetRoot)
  if (violations.length > 0) {
    for (const v of violations) console.error(`[${v.rule}] ${v.file}: ${v.detail}`)
    process.exit(1)
  }
}
