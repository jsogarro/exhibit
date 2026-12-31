import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { replayMutations, type MutationRow } from "../../../scripts/mutation-replay"

const ROOT = process.cwd()

function createMinimalFixtureRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mut-fixture-"))
  symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"))
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }), "utf8")
  writeFileSync(
    path.join(dir, "vitest.config.ts"),
    [
      'import { defineConfig } from "vitest/config"',
      "export default defineConfig({",
      "  test: {",
      '    projects: [{ test: { name: "unit", environment: "node", include: ["tests/unit/**/*.spec.ts"] } }],',
      "  },",
      "})",
      "",
    ].join("\n"),
    "utf8",
  )
  mkdirSync(path.join(dir, "core/domain"), { recursive: true })
  mkdirSync(path.join(dir, "tests/unit/stats"), { recursive: true })
  writeFileSync(
    path.join(dir, "core/domain/calc.ts"),
    [
      "export const Z_95 = 1.959963984540054",
      "export function add(a: number, b: number): number {",
      "  return a + b",
      "}",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    path.join(dir, "tests/unit/stats/calc.spec.ts"),
    [
      'import { describe, expect, it } from "vitest"',
      'import { add } from "../../../core/domain/calc"',
      'describe("calc", () => {',
      '  it("adds two numbers", () => {',
      "    expect(add(2, 3)).toBe(5)",
      "  })",
      "})",
      "",
    ].join("\n"),
    "utf8",
  )
  return dir
}

describe("mutation-replay", () => {
  it(
    "tooling: mutation-replay applies each row in a scratch copy and fails when a listed test survives",
    { timeout: 60_000 },
    () => {
    const fixtureDir = createMinimalFixtureRepo()
    try {
      const targetFile = path.join(fixtureDir, "core/domain/calc.ts")
      const originalSource = readFileSync(targetFile, "utf8")

      const killedRow: MutationRow = {
        id: "calc-add-flip",
        file: "core/domain/calc.ts",
        find: "return a + b",
        replace: "return a - b",
        testFile: "tests/unit/stats/calc.spec.ts",
        mustFail: ["adds two numbers"],
      }
      const killedRes = replayMutations(fixtureDir, [killedRow])
      expect(killedRes.ok, killedRes.errors.join("\n")).toBe(true)
      expect(readFileSync(targetFile, "utf8")).toBe(originalSource)

      const survivingRow: MutationRow = {
        id: "calc-noop-comment",
        file: "core/domain/calc.ts",
        find: "export const Z_95 = 1.959963984540054",
        replace: "export const Z_95 = 1.959963984540054 /* noop */",
        testFile: "tests/unit/stats/calc.spec.ts",
        mustFail: ["adds two numbers"],
      }
      const survivedRes = replayMutations(fixtureDir, [survivingRow])
      expect(survivedRes.ok).toBe(false)
      expect(survivedRes.errors.join("\n")).toContain("calc-noop-comment")

      const missingFindRow: MutationRow = {
        id: "calc-missing-find",
        file: "core/domain/calc.ts",
        find: "THIS_STRING_DOES_NOT_EXIST_ANYWHERE",
        replace: "x",
        mustFail: ["adds two numbers"],
      }
      const missingRes = replayMutations(fixtureDir, [missingFindRow])
      expect(missingRes.ok).toBe(false)
      expect(missingRes.errors.join("\n")).toContain("calc-missing-find")
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
    }
  })
})
