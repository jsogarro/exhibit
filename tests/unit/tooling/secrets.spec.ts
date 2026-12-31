import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { checkSecrets } from "../../../scripts/check-secrets"

describe("check:secrets", () => {
  it("tooling: check:secrets detects planted secrets and respects REQUIRE_GITLEAKS", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-sec-"))
    try {
      writeFileSync(path.join(dir, "clean.txt"), "hello world\n", "utf8")
      const cleanRes = checkSecrets(dir, { requireGitleaks: true })
      expect(cleanRes.ok, cleanRes.output).toBe(true)

      const syntheticKey = ["sk-or", "v1", "0123456789abcdef".repeat(3)].join("-")
      writeFileSync(path.join(dir, "leak.txt"), `OPENROUTER_API_KEY=${syntheticKey}\n`, "utf8")
      const leakRes = checkSecrets(dir, { requireGitleaks: true })
      expect(leakRes.ok).toBe(false)

      const missingBin = checkSecrets(dir, {
        gitleaksBin: "/nonexistent/gitleaks-bin",
        requireGitleaks: true,
      })
      expect(missingBin.ok).toBe(false)
      expect(missingBin.output).toMatch(/gitleaks/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
