import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runBackupLeaseCore } from "../../../core/application/backup/run"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("purge/backup-snapshot", () => {
  it("AC-93: the backup snapshot completes while another connection commits every 5 ms and passes integrity_check", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-backup-snap-"))
    const backupDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-backup-snap-out-"))
    dirs.push(dir, backupDir)

    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const catalogFiles = createSqliteCatalogFiles()

    const writerConn = new BetterSqlite3(path.join(dir, "catalog.db"))
    writerConn.pragma("busy_timeout = 5000")
    let commits = 0
    let stopped = false
    const timer = setInterval(() => {
      if (stopped) return
      try {
        writerConn
          .prepare(
            `insert into source (workspace_id, id, kind, name, config_json, created_at)
             values (?, ?, 'upload', ?, '{}', ?)`,
          )
          .run(prepared.defaultWorkspaceId, idGen.next("src"), `concurrent-${String(commits)}`, clock.now().toISOString())
        commits += 1
      } catch {
        // retry on next tick if busy
      }
    }, 5)

    try {
      await new Promise((r) => setTimeout(r, 25))
      const res = await runBackupLeaseCore(
        { dataRoot: dir, writer: store.writer, catalogFiles, leases, clock, leaseTtlMs: 60_000, maxWaitMs: 5_000 },
        { targetDir: backupDir, ownerId: "backup:snap" },
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(res.complete).toBe(true)
      expect(commits).toBeGreaterThan(0)
      const verified = await catalogFiles.verify(path.join(backupDir, "catalog.db"))
      expect(verified.ok).toBe(true)
      expect(verified.integrityErrors).toEqual([])
      expect(verified.foreignKeyErrors).toEqual([])
    } finally {
      stopped = true
      clearInterval(timer)
      writerConn.close()
      store.close()
    }
  })
})
