import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import ts from "typescript"

const SCAN_ROOTS = ["core", "http", "worker", "cli", "mcp", "app"] as const
const FORBIDDEN_METHOD_NAMES = new Set([
  "deleteAll",
  "delete_all",
  "deleteByFilter",
  "delete_by_filter",
])
const SELF_REL = "core/application/index/no-delete-all.ts"

function walkTsFiles(rootDir: string, relDir: string): string[] {
  const full = path.join(rootDir, relDir)
  if (!existsSync(full)) return []
  const out: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(rootDir, rel))
    } else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name) && rel !== SELF_REL) {
      out.push(rel)
    }
  }
  return out.toSorted()
}

export function scanTreeForForbiddenIndexDeletes(rootDir: string): readonly string[] {
  const violations: string[] = []
  for (const scanRoot of SCAN_ROOTS) {
    for (const relFile of walkTsFiles(rootDir, scanRoot)) {
      const content = readFileSync(path.join(rootDir, relFile), "utf8")
      const sf = ts.createSourceFile(relFile, content, ts.ScriptTarget.ES2022, true)
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const methodName = node.expression.name.text
          if (FORBIDDEN_METHOD_NAMES.has(methodName)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
            violations.push(`${relFile}:${String(line)}: forbidden index call .${methodName}()`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }
  return violations
}
