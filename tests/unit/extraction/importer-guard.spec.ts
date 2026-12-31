import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

describe("extraction/importer-guard", () => {
  it("private importer refuses to write inside the repository", () => {
    const importerPath = path.join(process.cwd(), "private/legacy-importer/import.ts")
    if (!existsSync(importerPath)) {
      console.log("skipped: source-only (private-importer)")
      return
    }
    const vitestBin = path.join(process.cwd(), "node_modules/.bin/vitest")
    const res = spawnSync(
      vitestBin,
      ["run", "--config", "private/vitest.config.ts", "-t", "refuses to write inside the repository"],
      { cwd: process.cwd(), encoding: "utf8" },
    )
    expect(res.status, res.stdout + res.stderr).toBe(0)
  })

  it("AC-142: private importer imports a legacy run that failed after extracting some pages", () => {
    const importerPath = path.join(process.cwd(), "private/legacy-importer/import.ts")
    if (!existsSync(importerPath)) {
      console.log("skipped: source-only (private-importer)")
      return
    }
    const vitestBin = path.join(process.cwd(), "node_modules/.bin/vitest")
    const res = spawnSync(
      vitestBin,
      ["run", "--config", "private/vitest.config.ts", "-t", "a legacy run that ended failed with some pages extracted"],
      { cwd: process.cwd(), encoding: "utf8" },
    )
    expect(res.status, res.stdout + res.stderr).toBe(0)
  })
})
