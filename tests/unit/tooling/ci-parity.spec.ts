import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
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

  it("pins ubuntu-24.04 and explicitly installs poppler-utils, ffmpeg, and unzip without retries, timeouts, or public artifacts", () => {
    const yaml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")
    expect(yaml).toMatch(/^\s*runs-on:\s*ubuntu-24\.04\s*$/m)
    expect(yaml).not.toMatch(/^\s*runs-on:\s*ubuntu-latest\s*$/m)
    const aptMatch = /apt-get install -y\s+([^\r\n]+)/.exec(yaml)
    expect(aptMatch, "missing apt-get install step").not.toBeNull()
    const pkgs = new Set((aptMatch?.[1] ?? "").trim().split(/\s+/))
    expect(pkgs.has("poppler-utils")).toBe(true)
    expect(pkgs.has("ffmpeg")).toBe(true)
    expect(pkgs.has("unzip")).toBe(true)
    expect(yaml).not.toMatch(/actions\/upload-artifact/i)
    expect(yaml).not.toMatch(/continue-on-error:\s*true/i)
    expect(yaml).not.toMatch(/timeout-minutes:/i)
  })

  it("reports only safe relative test file names and failure counts from vitest-integration.json on integration failure", () => {
    const yaml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")
    expect(yaml).toMatch(/^\s*id:\s*integration\s*$/m)
    expect(yaml).toMatch(/if:\s*failure\(\)\s*&&\s*steps\.integration\.outcome\s*==\s*'failure'/)

    const scriptMatch = /if:\s*failure\(\)\s*&&\s*steps\.integration\.outcome\s*==\s*'failure'[\s\S]*?node <<'EOF'\n([\s\S]*?)\n\s*EOF/.exec(
      yaml,
    )
    expect(scriptMatch, "missing inline node summary script after integration step").not.toBeNull()
    const scriptBody = scriptMatch?.[1] ?? ""

    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-ci-summary-"))
    try {
      mkdirSync(path.join(tmp, "reports"), { recursive: true })
      writeFileSync(
        path.join(tmp, "reports/vitest-integration.json"),
        JSON.stringify({
          testResults: [
            {
              name: "/home/runner/work/org/repo/tests/integration/catalog/smoke.spec.ts",
              status: "passed",
              assertionResults: [{ status: "passed" }],
            },
            {
              name: "/home/runner/work/org/repo/tests/integration/speech/capabilities.spec.ts",
              status: "failed",
              assertionResults: [
                { status: "passed" },
                { status: "failed", failureMessages: ["RAW_FAILURE_DETAIL /home/runner/work/secret"] },
                { status: "failed", failureMessages: ["ANOTHER_SECRET_STACK"] },
              ],
            },
            {
              name: "/tmp/private-host/tests/integration/exports/zip.spec.ts",
              status: "failed",
              assertionResults: [],
            },
          ],
        }),
        "utf8",
      )

      const out = execFileSync(process.execPath, ["-e", scriptBody], {
        cwd: tmp,
        encoding: "utf8",
      }).trim()
      expect(out.split(/\r?\n/)).toEqual([
        "tests/integration/speech/capabilities.spec.ts: 2 failed",
        "tests/integration/exports/zip.spec.ts: 1 failed",
      ])
      expect(out).not.toContain("/home/runner")
      expect(out).not.toContain("/tmp/private-host")
      expect(out).not.toContain("RAW_FAILURE_DETAIL")
      expect(out).not.toContain("ANOTHER_SECRET_STACK")
      expect(out).not.toContain("smoke.spec.ts")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
