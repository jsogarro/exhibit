import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadAllowlist } from "../../../scripts/release-check"
import { linkNodeModulesForNextBuild } from "../../helpers/built-server"

const ROOT = process.cwd()

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "coverage",
  "reports",
  "data",
  "backups",
  "private",
  "test-results",
  "playwright-report",
])

function copyAllowlistedTree(srcRoot: string, dstRoot: string, allowlist: readonly RegExp[]): string[] {
  const copied: string[] = []
  const walk = (relDir = ""): void => {
    const full = path.join(srcRoot, relDir)
    if (!existsSync(full)) return
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(rel)
      } else if (entry.isFile() && allowlist.some((re) => re.test(rel))) {
        const dst = path.join(dstRoot, rel)
        mkdirSync(path.dirname(dst), { recursive: true })
        copyFileSync(path.join(srcRoot, rel), dst)
        copied.push(rel)
      }
    }
  }
  walk()
  return copied
}

describe("release allowlist MU export build", () => {
  // Full allowlist export + Next.js build + TypeScript check measured 61-70 s under load 176-281.
  it("tooling: a fixture export contains ui/, app/(gallery)/ and app/fonts/ and builds", { timeout: 180_000 }, () => {
    const releaseCheckPatterns = loadAllowlist(ROOT)
    const expDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "exhibit-mu-allow-")))
    try {
      const copied = copyAllowlistedTree(ROOT, expDir, releaseCheckPatterns)
      expect(copied.some((p) => p.startsWith("ui/")), "allowlist must include ui/").toBe(true)
      expect(copied.some((p) => p.startsWith("app/(gallery)/")), "allowlist must include app/(gallery)/").toBe(true)
      expect(copied.some((p) => p.startsWith("app/fonts/") && p.endsWith(".woff2")), "allowlist must include app/fonts/*.woff2").toBe(true)
      expect(copied.includes("app/styles.css"), "allowlist must include app/styles.css").toBe(true)
      expect(copied.includes("tailwind.config.ts"), "allowlist must include tailwind.config.ts").toBe(true)
      expect(copied.includes("postcss.config.js"), "allowlist must include postcss.config.js").toBe(true)
      expect(copied.includes("playwright.ui.config.ts"), "allowlist must include playwright.ui.config.ts").toBe(true)

      linkNodeModulesForNextBuild({
        sourceNodeModules: path.join(ROOT, "node_modules"),
        appDir: expDir,
      })

      const genRes = spawnSync(
        path.join(expDir, "node_modules/.bin/openapi-typescript"),
        ["tests/contract/openapi.snapshot.json", "-o", "ui/api/schema.d.ts"],
        { cwd: expDir, encoding: "utf8" },
      )
      expect(genRes.status, `${genRes.stdout}\n${genRes.stderr}`).toBe(0)

      const buildRes = spawnSync(
        path.join(expDir, "node_modules/.bin/next"),
        ["build"],
        { cwd: expDir, encoding: "utf8", env: { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" } },
      )
      expect(buildRes.status, `${buildRes.stdout}\n${buildRes.stderr}`).toBe(0)
      expect(existsSync(path.join(expDir, ".next/BUILD_ID"))).toBe(true)
      expect(readFileSync(path.join(expDir, "release/allowlist.txt"), "utf8")).toContain("ui/")
    } finally {
      rmSync(expDir, { recursive: true, force: true })
    }
  })
})
