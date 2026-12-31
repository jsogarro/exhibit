import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { checkCoverage } from "../../../scripts/check-coverage"

function makeCoverageFile(counts: {
  readonly coveredLines: number
  readonly totalLines: number
  readonly coveredBranches: number
  readonly totalBranches: number
}): object {
  const { coveredLines, totalLines, coveredBranches, totalBranches } = counts
  const statementMap: Record<string, { start: { line: number; column: number }; end: { line: number; column: number } }> = {}
  const s: Record<string, number> = {}
  for (let i = 0; i < totalLines; i += 1) {
    statementMap[String(i)] = {
      start: { line: i + 1, column: 0 },
      end: { line: i + 1, column: 10 },
    }
    s[String(i)] = i < coveredLines ? 1 : 0
  }
  const branchMap: Record<string, { type: string; locations: object[] }> = {}
  const b: Record<string, number[]> = {}
  if (totalBranches > 0) {
    branchMap["0"] = {
      type: "if",
      locations: Array.from({ length: totalBranches }, () => ({
        start: { line: 1, column: 0 },
        end: { line: 1, column: 5 },
      })),
    }
    b["0"] = Array.from({ length: totalBranches }, (_, i) => (i < coveredBranches ? 1 : 0))
  }
  return {
    statementMap,
    s,
    branchMap,
    b,
    fnMap: {},
    f: {},
  }
}

describe("check:coverage", () => {
  it("tooling: check:coverage fails below the floor or when the floor is lowered", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cov-"))
    try {
      const domainFile = path.join(dir, "core/domain/sample.ts")
      mkdirSync(path.dirname(domainFile), { recursive: true })
      writeFileSync(domainFile, "export const x = 1\n", "utf8")

      const covDir = path.join(dir, "coverage/unit")
      mkdirSync(covDir, { recursive: true })

      // Case 1: meets 90% and floor (92/92) -> pass
      writeFileSync(
        path.join(dir, "coverage-floor.json"),
        JSON.stringify({ lines: 92, branches: 92 }),
        "utf8",
      )
      writeFileSync(
        path.join(covDir, "coverage-final.json"),
        JSON.stringify({ [domainFile]: makeCoverageFile({ coveredLines: 95, totalLines: 100, coveredBranches: 95, totalBranches: 100 }) }),
        "utf8",
      )
      expect(checkCoverage({ rootDir: dir, baseFloor: { lines: 90, branches: 90 } }).ok).toBe(true)

      // Case 2: below 90% hard floor -> fail
      writeFileSync(
        path.join(covDir, "coverage-final.json"),
        JSON.stringify({ [domainFile]: makeCoverageFile({ coveredLines: 85, totalLines: 100, coveredBranches: 95, totalBranches: 100 }) }),
        "utf8",
      )
      const belowHard = checkCoverage({ rootDir: dir, baseFloor: { lines: 90, branches: 90 } })
      expect(belowHard.ok).toBe(false)
      expect(belowHard.errors.join("\n")).toMatch(/lines/i)

      // Case 3: above 90% but below coverage-floor.json (92%) -> fail
      writeFileSync(
        path.join(covDir, "coverage-final.json"),
        JSON.stringify({ [domainFile]: makeCoverageFile({ coveredLines: 91, totalLines: 100, coveredBranches: 95, totalBranches: 100 }) }),
        "utf8",
      )
      const belowFloor = checkCoverage({ rootDir: dir, baseFloor: { lines: 90, branches: 90 } })
      expect(belowFloor.ok).toBe(false)

      // Case 4: lowered coverage-floor.json compared to base -> fail
      writeFileSync(
        path.join(dir, "coverage-floor.json"),
        JSON.stringify({ lines: 90, branches: 90 }),
        "utf8",
      )
      writeFileSync(
        path.join(covDir, "coverage-final.json"),
        JSON.stringify({ [domainFile]: makeCoverageFile({ coveredLines: 95, totalLines: 100, coveredBranches: 95, totalBranches: 100 }) }),
        "utf8",
      )
      const lowered = checkCoverage({ rootDir: dir, baseFloor: { lines: 95, branches: 90 } })
      expect(lowered.ok).toBe(false)
      expect(lowered.errors.join("\n")).toMatch(/lowered/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
