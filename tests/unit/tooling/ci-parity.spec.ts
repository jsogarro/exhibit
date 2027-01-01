import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

const ROOT = process.cwd()

function expectedChromeChannelPath(): string {
  if (process.platform === "darwin") {
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA ?? "C:\\Users\\test\\AppData\\Local",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    )
  }
  return "/opt/google/chrome/chrome"
}

async function loadBrowserProject(githubActions: string | undefined) {
  vi.resetModules()
  if (githubActions === undefined) {
    vi.stubEnv("GITHUB_ACTIONS", "")
    delete process.env.GITHUB_ACTIONS
  } else {
    vi.stubEnv("GITHUB_ACTIONS", githubActions)
  }
  const mod = await import("../../../playwright.config")
  const project = mod.default.projects?.find((p) => p.name === "browser")
  expect(project, "missing browser project in playwright.config.ts").toBeDefined()
  return project?.use
}

async function loadRequireChromium(existingPaths: ReadonlySet<string>) {
  vi.resetModules()
  vi.doMock("node:fs", () => ({
    existsSync: (p: string) => existingPaths.has(p),
    readdirSync: () => [],
  }))
  return import("../../helpers/require-chromium")
}

afterEach(() => {
  vi.doUnmock("node:fs")
  vi.unstubAllEnvs()
  vi.resetModules()
})

function extractIntegrationSummaryScript(yaml: string): string {
  const match =
    /if:\s*failure\(\)\s*&&\s*steps\.integration\.outcome\s*==\s*'failure'[\s\S]*?node <<'EOF'\n([\s\S]*?)\n\s*EOF/.exec(
      yaml,
    )
  expect(match, "missing inline node summary script after integration step").not.toBeNull()
  return match?.[1] ?? ""
}

function runSummaryScript(scriptBody: string, reportContent: string | null): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-ci-summary-"))
  try {
    if (reportContent !== null) {
      mkdirSync(path.join(tmp, "reports"), { recursive: true })
      writeFileSync(path.join(tmp, "reports/vitest-integration.json"), reportContent, "utf8")
    }
    const res = spawnSync(process.execPath, ["-e", scriptBody], { cwd: tmp, encoding: "utf8" })
    return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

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

  it("reports only allowlisted relative tests/integration/...spec.ts[x] paths and failure counts without leaking raw details or arbitrary basenames", () => {
    const yaml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")
    expect(yaml).toMatch(/^\s*id:\s*integration\s*$/m)
    expect(yaml).toMatch(/if:\s*failure\(\)\s*&&\s*steps\.integration\.outcome\s*==\s*'failure'/)
    const scriptBody = extractIntegrationSummaryScript(yaml)

    const res = runSummaryScript(
      scriptBody,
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
            name: "/tmp/private-host/tests/integration/exports/zip.spec.tsx",
            status: "failed",
            assertionResults: [],
          },
          {
            name: "/home/runner/SECRET_BASENAME_LEAK",
            status: "failed",
            assertionResults: [{ status: "failed" }],
          },
          {
            name: "/home/runner/tests/integration/../secret-traversal.spec.ts",
            status: "failed",
            assertionResults: [{ status: "failed" }],
          },
        ],
      }),
    )

    expect(res.status).toBe(0)
    expect(res.stderr).toBe("")
    expect(res.stdout.split(/\r?\n/)).toEqual([
      "tests/integration/speech/capabilities.spec.ts: 2 failed",
      "tests/integration/exports/zip.spec.tsx: 1 failed",
      "unknown integration test file: 1 failed",
      "unknown integration test file: 1 failed",
    ])
    for (const forbidden of [
      "/home/runner",
      "/tmp/private-host",
      "RAW_FAILURE_DETAIL",
      "ANOTHER_SECRET_STACK",
      "SECRET_BASENAME_LEAK",
      "secret-traversal",
      "smoke.spec.ts",
    ]) {
      expect(res.stdout).not.toContain(forbidden)
    }
  })

  it("emits a fixed generic diagnostic without raw content when vitest-integration.json is missing, truncated, or unexpected shape", () => {
    const yaml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")
    const scriptBody = extractIntegrationSummaryScript(yaml)

    const truncated = runSummaryScript(scriptBody, '{"testResults":[{"name":"SECRET_TRUNCATED_TOKEN')
    expect(truncated.status).toBe(0)
    expect(truncated.stderr).toBe("")
    expect(truncated.stdout).toBe("integration report unavailable or malformed")
    expect(truncated.stdout).not.toContain("SECRET_TRUNCATED_TOKEN")

    const badShape = runSummaryScript(scriptBody, JSON.stringify({ unexpected: "SECRET_SHAPE_VALUE" }))
    expect(badShape.status).toBe(0)
    expect(badShape.stderr).toBe("")
    expect(badShape.stdout).toBe("integration report unavailable or malformed")
    expect(badShape.stdout).not.toContain("SECRET_SHAPE_VALUE")

    const missing = runSummaryScript(scriptBody, null)
    expect(missing.status).toBe(0)
    expect(missing.stderr).toBe("")
    expect(missing.stdout).toBe("integration report unavailable or malformed")
  })

  it("installs both chromium-headless-shell and chrome in ci.yml", () => {
    const yaml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8")
    expect(yaml).toMatch(/playwright install --with-deps chromium-headless-shell/)
    expect(yaml).toMatch(/playwright install --with-deps chrome/)
  })

  it("selects sandboxed chrome channel in playwright.config.ts only when GITHUB_ACTIONS is true", async () => {
    for (const nonCiValue of [undefined, "", "false", "1"]) {
      const localUse = await loadBrowserProject(nonCiValue)
      expect(localUse?.browserName).toBe("chromium")
      expect(localUse?.channel).toBeUndefined()
      expect(localUse?.headless).toBe(true)
      expect(localUse?.launchOptions?.chromiumSandbox).toBe(true)
    }

    const ciUse = await loadBrowserProject("true")
    expect(ciUse?.browserName).toBe("chromium")
    expect(ciUse?.channel).toBe("chrome")
    expect(ciUse?.headless).toBe(true)
    expect(ciUse?.launchOptions?.chromiumSandbox).toBe(true)

    const uiMod = await import("../../../playwright.ui.config")
    const uiProjects = uiMod.default.projects ?? []
    expect(uiProjects.length).toBeGreaterThan(0)
    for (const project of uiProjects) {
      expect(project.use?.channel).toBe("chrome")
      expect(project.use?.launchOptions?.chromiumSandbox).toBe(true)
    }
  })

  it("matches requireChromium binary detection to GITHUB_ACTIONS chrome channel vs local headless shell", async () => {
    const expectedChromePath = expectedChromeChannelPath()

    vi.stubEnv("GITHUB_ACTIONS", "true")
    vi.stubEnv("REQUIRE_CHROMIUM", "1")
    const withChromeOnly = await loadRequireChromium(new Set([expectedChromePath]))
    expect(withChromeOnly.requireChromium()).toBe(expectedChromePath)

    const withNoChrome = await loadRequireChromium(new Set())
    expect(() => withNoChrome.requireChromium()).toThrow(/npx playwright install chrome/)

    delete process.env.GITHUB_ACTIONS
    const withNoHeadless = await loadRequireChromium(new Set([expectedChromePath]))
    expect(() => withNoHeadless.requireChromium()).toThrow(/npx playwright install chromium-headless-shell/)
  })

  it("keeps tests/browser/smoke.spec.ts title accurate across headless shell and chrome channel", () => {
    const smokeSrc = readFileSync(path.join(ROOT, "tests/browser/smoke.spec.ts"), "utf8")
    expect(smokeSrc).not.toContain("launches the headless shell")
  })
})
