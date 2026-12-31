import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { scanAuditPruneMarkWriters } from "../../../core/application/audit/check-writers"

const ROOT = process.cwd()

function withTempTree(files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-audit-writers-"))
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("core/application/audit/check-writers", () => {
  it("AC-17: a write to audit_prune_mark outside retention.sweep and W03's first-start transaction fails the source check", () => {
    expect(scanAuditPruneMarkWriters(ROOT)).toEqual([])

    withTempTree(
      {
        "core/application/rogue.ts": `export const q = "update audit_prune_mark set before_seq = 999"\n`,
      },
      (dir) => {
        const violations = scanAuditPruneMarkWriters(dir)
        expect(violations.length).toBeGreaterThan(0)
        expect(violations[0].file).toBe("core/application/rogue.ts")
      },
    )

    withTempTree(
      {
        "core/adapters/catalog-sqlite/store.ts": `export const q = "update audit_prune_mark set before_seq = 5"\n`,
      },
      (dir) => {
        const violations = scanAuditPruneMarkWriters(dir)
        expect(violations.length).toBeGreaterThan(0)
      },
    )

    withTempTree(
      {
        "core/adapters/catalog-sqlite/store.ts": `export const q = "insert or ignore into audit_prune_mark (workspace_id, before_seq) values (?, 0)"\n`,
        "core/adapters/catalog-sqlite/retention.ts": `export const q = "update audit_prune_mark set before_seq = ? where workspace_id = ?"\n`,
      },
      (dir) => {
        expect(scanAuditPruneMarkWriters(dir)).toEqual([])
      },
    )
  })
})
