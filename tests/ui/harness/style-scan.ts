import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import ts from "typescript"

const FORBIDDEN_UI_PREFIXES = ["core/", "http/", "worker/", "mcp/", "cli/", "app/"]

export interface UiImportViolation {
  readonly file: string
  readonly detail: string
}

function walkTsFiles(rootDir: string, relDir: string): string[] {
  const full = path.join(rootDir, relDir)
  if (!existsSync(full)) return []
  const files: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(rootDir, rel))
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(rel)
    }
  }
  return files.toSorted()
}

function resolveTarget(fromRel: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null
  return path.posix
    .normalize(path.posix.join(path.posix.dirname(fromRel), spec))
    .replace(/\.(?:[cm]?[jt]sx?)$/, "")
}

function extractPropKey(name: ts.PropertyName): string | null {
  if (ts.isStringLiteral(name) || ts.isIdentifier(name)) {
    return name.text
  }
  return null
}

function inspectStyleAttr(relFile: string, init: ts.JsxAttributeValue | undefined): UiImportViolation[] {
  if (!init) return []
  if (ts.isStringLiteral(init)) {
    return [{ file: relFile, detail: "style prop must be an object setting CSS custom properties only" }]
  }
  if (!ts.isJsxExpression(init) || !init.expression || !ts.isObjectLiteralExpression(init.expression)) {
    return []
  }
  const violations: UiImportViolation[] = []
  for (const prop of init.expression.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const key = extractPropKey(prop.name)
    if (!key?.startsWith("--")) {
      violations.push({
        file: relFile,
        detail: `style prop sets non-custom property "${key ?? "(computed)"}" (D150 allows "--*" only)`,
      })
    }
  }
  return violations
}

export function scanStyleProps(relFile: string, content: string): UiImportViolation[] {
  if (!relFile.endsWith(".tsx")) return []
  const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
  const violations: UiImportViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === "style") {
      violations.push(...inspectStyleAttr(relFile, node.initializer))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function checkUiFile(rootDir: string, rel: string): UiImportViolation[] {
  const content = readFileSync(path.join(rootDir, rel), "utf8")
  const specs = ts.preProcessFile(content, true, true).importedFiles.map((f) => f.fileName)
  const violations: UiImportViolation[] = []
  for (const spec of specs) {
    const target = resolveTarget(rel, spec)
    if (target && FORBIDDEN_UI_PREFIXES.some((p) => target.startsWith(p))) {
      violations.push({ file: rel, detail: `ui/** may not import "${spec}" (-> "${target}")` })
    }
  }
  return [...violations, ...scanStyleProps(rel, content)]
}

function checkGalleryFile(rootDir: string, rel: string): UiImportViolation[] {
  const content = readFileSync(path.join(rootDir, rel), "utf8")
  const specs = ts.preProcessFile(content, true, true).importedFiles.map((f) => f.fileName)
  const violations: UiImportViolation[] = []
  for (const spec of specs) {
    const allowedPkg = spec === "react" || spec === "next" || spec.startsWith("next/")
    const target = resolveTarget(rel, spec)
    const allowedTarget =
      target !== null &&
      (target.startsWith("ui/") || target === "app/_boundary/page-gate" || target.startsWith("app/(gallery)/"))
    if (!allowedPkg && !allowedTarget) {
      violations.push({ file: rel, detail: `app/(gallery)/** may not import "${spec}"` })
    }
  }
  return [...violations, ...scanStyleProps(rel, content)]
}

export function scanUiImports(rootDir: string): UiImportViolation[] {
  return [
    ...walkTsFiles(rootDir, "ui").flatMap((rel) => checkUiFile(rootDir, rel)),
    ...walkTsFiles(rootDir, "app/(gallery)").flatMap((rel) => checkGalleryFile(rootDir, rel)),
  ]
}
