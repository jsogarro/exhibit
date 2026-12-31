import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

const ROOT = process.cwd()
const nextPkg = JSON.parse(
  readFileSync(path.join(ROOT, "node_modules/next/package.json"), "utf8"),
) as { readonly version: string }

function findRouteFiles(dir: string, rel = "app"): string[] {
  const full = path.join(dir, rel)
  if (!existsSync(full)) {
    return []
  }
  const out: string[] = []
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...findRouteFiles(dir, child))
    } else if (entry.name === "route.ts") {
      out.push(child)
    }
  }
  return out.toSorted()
}

describe(`http/node-runtime (next@${nextPkg.version})`, () => {
  it("AC-144: route handlers touching SQLite run on the Node runtime under the installed next version", () => {
    expect(nextPkg.version).toMatch(/^\d+\.\d+\.\d+/)
    const routes = findRouteFiles(ROOT)
    expect(routes.length).toBeGreaterThan(0)

    for (const file of routes) {
      const content = readFileSync(path.join(ROOT, file), "utf8")
      expect(
        /export\s+const\s+runtime\s*=\s*["']nodejs["']/.test(content),
        `${file} must export runtime = "nodejs"`,
      ).toBe(true)
    }

    const nextConfig = readFileSync(path.join(ROOT, "next.config.mjs"), "utf8")
    expect(nextConfig).toContain("better-sqlite3")
    expect(nextConfig).toContain("sqlite-vec")
    expect(nextConfig).toContain("sharp")
  })
})
