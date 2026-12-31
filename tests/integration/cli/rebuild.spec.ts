import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { spawnGuarded } from "../../helpers/spawn"

describe("chart-search rebuild --projection", () => {
  it("AC-13: on a data root that was never prepared it exits non-zero with a not-prepared message and creates nothing", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-rebuild-cli-"))
    try {
      const res = spawnGuarded(path.resolve(process.cwd(), "bin/chart-search"), ["rebuild", "--projection"], {
        cwd: process.cwd(),
        env: { ...process.env, CS_DATA_ROOT: root },
      })
      expect(res.status).not.toBe(0)
      expect(res.stderr).toContain("has not been prepared")
      expect(readdirSync(root)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
