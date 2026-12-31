import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

const ROOT = process.cwd()

describe("ci.yml parity", () => {
  it("AC-8: ci.yml steps and REQUIRE_* variables equal npm run ci", () => {
    const workflowPath = path.join(ROOT, ".github/workflows/ci.yml")
    expect(existsSync(workflowPath), "missing .github/workflows/ci.yml").toBe(true)

    const yaml = readFileSync(workflowPath, "utf8")
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      readonly scripts: Readonly<Record<string, string>>
    }

    const expectedSteps = pkg.scripts.ci
      .split("&&")
      .map((s) => s.trim())
      .filter(Boolean)

    const yamlRunSteps = Array.from(yaml.matchAll(/^\s*run:\s*(npm run [^\r\n]+)$/gm), (m) =>
      m[1].trim(),
    )
    expect(yamlRunSteps).toEqual(expectedSteps)

    expect(yaml).toMatch(/REQUIRE_POPPLER:\s*["']?1["']?/)
    expect(yaml).toMatch(/REQUIRE_CHROMIUM:\s*["']?1["']?/)
    expect(yaml).toMatch(/REQUIRE_GITLEAKS:\s*["']?1["']?/)

    expect(yaml).toMatch(/fetch-depth:\s*0/)
    expect(yaml).toMatch(/playwright install.*chromium-headless-shell/)
    expect(yaml).not.toContain("OPENROUTER_API_KEY")
    expect(yaml).not.toMatch(/\bgit push\b/)
  })
})
