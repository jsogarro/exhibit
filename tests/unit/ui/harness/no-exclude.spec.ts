import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

const FORBIDDEN_RE = /\b(?:exclude|disableRules|withRules)\s*\(/

function checkFileExclusion(full: string, rel: string, hits: string[]): void {
  if (!/\.(?:ts|tsx|js|mjs)$/.test(rel) || rel === "harness/axe.ts") {
    return
  }
  if (FORBIDDEN_RE.test(readFileSync(full, "utf8"))) {
    hits.push(`tests/ui/${rel}`)
  }
}

function scanAxeExclusions(testsUiDir: string): string[] {
  if (!existsSync(testsUiDir)) {
    return ["tests/ui/ directory does not exist"]
  }
  const hits: string[] = []
  const walk = (dir: string, relDir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(full, rel)
      } else {
        checkFileExclusion(full, rel, hits)
      }
    }
  }
  walk(testsUiDir, "")
  return hits
}

describe("harness axe exclusion guard", () => {
  it("harness: exclude(, disableRules( and withRules( appear in no file under tests/ui/ except tests/ui/harness/axe.ts", () => {
    const realTestsUi = path.join(process.cwd(), "tests/ui")
    expect(existsSync(path.join(realTestsUi, "harness/axe.ts")), "tests/ui/harness/axe.ts must exist").toBe(true)
    expect(scanAxeExclusions(realTestsUi)).toEqual([])

    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-no-excl-"))
    try {
      mkdirSync(path.join(tmp, "browser/shell"), { recursive: true })
      mkdirSync(path.join(tmp, "harness"), { recursive: true })
      writeFileSync(path.join(tmp, "harness/axe.ts"), "export const ok = (b: { exclude: (s: string) => void }) => b.exclude('#x')\n", "utf8")
      writeFileSync(path.join(tmp, "browser/shell/bad.spec.ts"), "builder.disableRules(['color-contrast'])\n", "utf8")
      expect(scanAxeExclusions(tmp)).toEqual(["tests/ui/browser/shell/bad.spec.ts"])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
