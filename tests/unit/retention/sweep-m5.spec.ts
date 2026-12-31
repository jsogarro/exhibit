import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { runRetentionSweep } from "../../../core/application/retention/sweep"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("retention/sweep-m5", () => {
  it("AC-128@M5: trash older than CS_TRASH_DAYS is purged by the sweep and nothing younger", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ret-m5-"))
    dirs.push(dir)
    const now = new Date("2026-12-24T12:00:00.000Z")
    const clock = { now: () => now }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = idGen.next("src")
      const oldDocId = idGen.next("doc")
      const youngDocId = idGen.next("doc")
      const liveDocId = idGen.next("doc")
      const oldDeletedAt = new Date(now.getTime() - 31 * 86_400_000).toISOString()
      const youngDeletedAt = new Date(now.getTime() - 29 * 86_400_000).toISOString()

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now.toISOString())
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'old.pdf', 'Old', ?, ?)").run(wsId, oldDocId, srcId, oldDeletedAt, oldDeletedAt)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'young.pdf', 'Young', ?, ?)").run(wsId, youngDocId, srcId, youngDeletedAt, youngDeletedAt)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'live.pdf', 'Live', ?, null)").run(wsId, liveDocId, srcId, oldDeletedAt)
      })

      const res = await runRetentionSweep({ catalog: store, clock, periods: { trashDays: 30 } })
      expect(res.deleted.trashPurgesEnqueued).toBe(1)

      const jobs = store.writer.readOnly((db) =>
        db.prepare("select type, payload_json from job where workspace_id = ? and type = 'deletion.purge'").all(wsId) as { type: string; payload_json: string }[],
      )
      expect(jobs).toHaveLength(1)
      expect(JSON.parse(jobs[0].payload_json)).toMatchObject({ documentId: oldDocId })
    } finally {
      store.close()
    }
  })
})
