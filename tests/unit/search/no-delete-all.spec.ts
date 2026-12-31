import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { scanTreeForForbiddenIndexDeletes } from "../../../core/application/index/no-delete-all"

describe("no-delete-all static guard", () => {
  it("AC-39: the source tree contains no delete-all or delete-by-filter call on the index port", () => {
    const realViolations = scanTreeForForbiddenIndexDeletes(process.cwd())
    expect(realViolations).toEqual([])

    // Positive control: a planted deleteAll / deleteByFilter call is caught
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-nodeleteall-"))
    try {
      mkdirSync(path.join(tmp, "core/application/search"), { recursive: true })
      writeFileSync(
        path.join(tmp, "core/application/search/bad.ts"),
        [
          "export async function bad(index: { deleteAll(): Promise<void>; deleteByFilter(f: unknown): Promise<void> }) {",
          "  await index.deleteAll()",
          "  await index.deleteByFilter({ workspaceId: 'ws_1' })",
          "}",
        ].join("\n"),
        "utf8",
      )
      const planted = scanTreeForForbiddenIndexDeletes(tmp)
      expect(planted.length).toBeGreaterThanOrEqual(2)
      expect(planted.some((v) => v.includes("deleteAll"))).toBe(true)
      expect(planted.some((v) => v.includes("deleteByFilter"))).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
