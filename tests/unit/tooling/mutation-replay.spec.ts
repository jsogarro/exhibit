import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { deriveRunner, replayMutations, type MutationRow } from "../../../scripts/mutation-replay"

describe("mutation-replay", () => {
  it("tooling: mutation-replay validates target file and find string before copying scratch repo", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mut-precheck-"))
    const blocked = path.join(dir, "unreadable.txt")
    try {
      mkdirSync(path.join(dir, "src"), { recursive: true })
      writeFileSync(path.join(dir, "src/calc.ts"), "export const x = 1\n", "utf8")
      writeFileSync(blocked, "x\n", "utf8")
      chmodSync(blocked, 0o000)

      const missingFileRow: MutationRow = {
        id: "calc-missing-file",
        file: "src/does-not-exist.ts",
        find: "x",
        replace: "y",
        mustFail: ["adds"],
      }
      const missingFileRes = replayMutations(dir, [missingFileRow])
      expect(missingFileRes.ok).toBe(false)
      expect(missingFileRes.errors.join("\n")).toContain("calc-missing-file")

      const missingFindRow: MutationRow = {
        id: "calc-missing-find",
        file: "src/calc.ts",
        find: "THIS_STRING_DOES_NOT_EXIST_ANYWHERE",
        replace: "x",
        mustFail: ["adds"],
      }
      const missingFindRes = replayMutations(dir, [missingFindRow])
      expect(missingFindRes.ok).toBe(false)
      expect(missingFindRes.errors.join("\n")).toContain("calc-missing-find")
      expect(deriveRunner("tests/unit/stats/stats.spec.ts")).toBe("vitest")
      expect(deriveRunner("tests/ui/browser/smoke.spec.ts")).toBe("playwright")
    } finally {
      chmodSync(blocked, 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
