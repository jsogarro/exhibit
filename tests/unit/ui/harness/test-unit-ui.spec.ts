import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

const ROOT = process.cwd()

describe("test:unit ui project integration", () => {
  it("ui project: a failing tests/unit/ui spec fails npm run test:unit and its result lands in reports/vitest-ui.json", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      readonly scripts: Readonly<Record<string, string>>
    }
    expect(pkg.scripts["test:unit"]).toContain("--project ui")
    expect(pkg.scripts["test:unit"]).toContain("reports/vitest-ui.json")

    const scratch = mkdtempSync(path.join(os.tmpdir(), "exhibit-ui-proj-"))
    try {
      mkdirSync(path.join(scratch, "tests/unit/ui"), { recursive: true })
      mkdirSync(path.join(scratch, "reports"), { recursive: true })
      symlinkSync(path.join(ROOT, "node_modules"), path.join(scratch, "node_modules"))
      writeFileSync(
        path.join(scratch, "vitest.config.ts"),
        `import { defineConfig } from "vitest/config"\nexport default defineConfig({ test: { projects: [{ test: { name: "ui", environment: "jsdom", include: ["tests/unit/ui/**/*.spec.ts"] } }] } })\n`,
        "utf8",
      )
      writeFileSync(
        path.join(scratch, "tests/unit/ui/x.spec.ts"),
        `import { describe, expect, it } from "vitest"\ndescribe("planted", () => { it("planted ui failure", () => { expect(1).toBe(2) }) })\n`,
        "utf8",
      )
      const reportPath = path.join(scratch, "reports/vitest-ui.json")
      const vitestBin = path.join(ROOT, "node_modules/.bin/vitest")
      const res = spawnSync(
        vitestBin,
        ["run", "--project", "ui", "--root", scratch, "--reporter=json", `--outputFile=${reportPath}`],
        { cwd: scratch, encoding: "utf8" },
      )
      expect(res.status).not.toBe(0)
      expect(existsSync(reportPath)).toBe(true)
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        readonly numFailedTests: number
        readonly testResults: readonly { readonly assertionResults: readonly { readonly title: string; readonly status: string }[] }[]
      }
      expect(report.numFailedTests).toBe(1)
      const failed = report.testResults.flatMap((r) => r.assertionResults).find((a) => a.title === "planted ui failure")
      expect(failed?.status).toBe("failed")
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
