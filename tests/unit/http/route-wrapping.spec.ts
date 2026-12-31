import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import ts from "typescript"
import { describe, expect, it } from "vitest"

const ROOT = process.cwd()

interface RouteWrappingViolation {
  readonly file: string
  readonly detail: string
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
const EXEMPT_PAGES = new Set(["app/layout.tsx", "app/unauthorized.tsx", "app/forbidden.tsx"])

function walkAppFiles(rootDir: string, relDir = "app"): string[] {
  const full = path.join(rootDir, relDir)
  if (!existsSync(full)) {
    return []
  }
  const out: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...walkAppFiles(rootDir, rel))
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(rel)
    }
  }
  return out.toSorted()
}

function isWithBoundaryCall(expr: ts.Expression): boolean {
  return ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "withBoundary"
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
}

function inspectRouteNode(
  node: ts.Node,
  rel: string,
): { readonly found: boolean; readonly violations: RouteWrappingViolation[] } {
  if (ts.isFunctionDeclaration(node) && node.name && HTTP_METHODS.has(node.name.text) && hasExportModifier(node)) {
    return { found: true, violations: [{ file: rel, detail: `Exported ${node.name.text} must use withBoundary()` }] }
  }
  if (!ts.isVariableStatement(node) || !hasExportModifier(node)) {
    return { found: false, violations: [] }
  }
  let found = false
  const violations: RouteWrappingViolation[] = []
  for (const decl of node.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name) || !HTTP_METHODS.has(decl.name.text)) {
      continue
    }
    found = true
    if (!decl.initializer || !isWithBoundaryCall(decl.initializer)) {
      violations.push({ file: rel, detail: `Exported ${decl.name.text} must call withBoundary(...)` })
    }
  }
  return { found, violations }
}

function checkRouteFile(sf: ts.SourceFile, rel: string): RouteWrappingViolation[] {
  const violations: RouteWrappingViolation[] = []
  let foundHandler = false
  for (const stmt of sf.statements) {
    const res = inspectRouteNode(stmt, rel)
    if (res.found) {
      foundHandler = true
    }
    violations.push(...res.violations)
  }
  return foundHandler ? violations : [...violations, { file: rel, detail: "Route file exports no HTTP handler" }]
}

function isRequirePageAwait(expr: ts.Expression): boolean {
  return (
    ts.isAwaitExpression(expr) &&
    ts.isCallExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === "requirePage"
  )
}

function isAwaitRequirePageStatement(stmt: ts.Statement | undefined): boolean {
  if (!stmt) {
    return false
  }
  if (ts.isExpressionStatement(stmt)) {
    return isRequirePageAwait(stmt.expression)
  }
  if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
    const init = stmt.declarationList.declarations[0].initializer
    return init !== undefined && isRequirePageAwait(init)
  }
  return false
}

function checkPageOrLayoutFile(sf: ts.SourceFile, rel: string): RouteWrappingViolation[] {
  let defaultBody: ts.Block | undefined
  ts.forEachChild(sf, (node) => {
    if (
      ts.isFunctionDeclaration(node) &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) &&
      node.body
    ) {
      defaultBody = node.body
    }
  })
  if (!defaultBody) {
    return [{ file: rel, detail: "Page or layout must default-export an async function calling await requirePage() first" }]
  }
  return isAwaitRequirePageStatement(defaultBody.statements[0])
    ? []
    : [{ file: rel, detail: "First statement of default export must be await requirePage()" }]
}

function isAllowedRootLayoutImport(spec: string): boolean {
  return (
    spec === "react" ||
    spec === "next/headers" ||
    spec === "./styles.css" ||
    /(?:^|\/)ui\/(?:prefs|tokens)(?:\/|$|\.)/.test(spec)
  )
}

function checkExemptFile(sf: ts.SourceFile, rel: string): RouteWrappingViolation[] {
  const violations: RouteWrappingViolation[] = []
  ts.forEachChild(sf, (node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) {
      return
    }
    const spec = node.moduleSpecifier.text
    if (rel === "app/layout.tsx" && !isAllowedRootLayoutImport(spec)) {
      violations.push({ file: rel, detail: `Root layout may not import "${spec}"` })
    } else if (rel !== "app/layout.tsx" && (spec.includes("core/") || spec.includes("http/") || spec.includes("better-sqlite3"))) {
      violations.push({ file: rel, detail: `Interrupt page ${rel} may not import "${spec}"` })
    }
  })
  return violations
}

function checkAppRouteWrapping(rootDir: string): RouteWrappingViolation[] {
  const violations: RouteWrappingViolation[] = []
  for (const rel of walkAppFiles(rootDir)) {
    const sf = ts.createSourceFile(rel, readFileSync(path.join(rootDir, rel), "utf8"), ts.ScriptTarget.ES2022, true)
    const base = path.posix.basename(rel)
    if (base === "route.ts") {
      violations.push(...checkRouteFile(sf, rel))
    } else if (EXEMPT_PAGES.has(rel)) {
      violations.push(...checkExemptFile(sf, rel))
    } else if (base === "page.tsx" || base === "layout.tsx") {
      violations.push(...checkPageOrLayoutFile(sf, rel))
    }
  }
  return violations
}

function withTempApp(files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wrap-"))
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("http/route-wrapping", () => {
  it("AC-144: every app route goes through withBoundary and every page calls requirePage first", () => {
    expect(checkAppRouteWrapping(ROOT)).toEqual([])

    withTempApp(
      { "app/rogue/route.ts": `export const runtime = "nodejs"\nexport async function GET() { return new Response("ok") }\n` },
      (dir) => {
        const errs = checkAppRouteWrapping(dir)
        expect(errs.length).toBeGreaterThan(0)
        expect(errs[0].file).toBe("app/rogue/route.ts")
      },
    )

    withTempApp(
      { "app/secret/page.tsx": `export default async function Page() { return <div>secret</div> }\n` },
      (dir) => {
        const errs = checkAppRouteWrapping(dir)
        expect(errs.length).toBeGreaterThan(0)
        expect(errs[0].file).toBe("app/secret/page.tsx")
      },
    )

    withTempApp(
      { "app/nested/layout.tsx": `export default async function Layout({ children }: { children: React.ReactNode }) { return <div>{children}</div> }\n` },
      (dir) => {
        const errs = checkAppRouteWrapping(dir)
        expect(errs.length).toBeGreaterThan(0)
        expect(errs[0].file).toBe("app/nested/layout.tsx")
      },
    )

    withTempApp(
      { "app/layout.tsx": `import { compose } from "../core/compose"\nexport default async function RootLayout({ children }: { children: React.ReactNode }) { void compose; return <html><body>{children}</body></html> }\n` },
      (dir) => {
        const errs = checkAppRouteWrapping(dir)
        expect(errs.length).toBeGreaterThan(0)
        expect(errs[0].file).toBe("app/layout.tsx")
      },
    )
  })
})
