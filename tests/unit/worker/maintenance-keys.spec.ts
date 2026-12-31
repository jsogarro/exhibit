import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteJobQueue, maintenanceJobKey } from "../../../core/adapters/queue-sqlite"
import { runStartSupervisor } from "../../../cli/start"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("maintenance keys", () => {
  it("AC-18: a maintenance job's key carries its occurrence, so a second day's run is enqueued after the first finished", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-maint-keys-"))
    try {
      let nowMs = Date.parse("2026-12-24T02:00:00.000Z")
      const clock = { now: () => new Date(nowMs) }
      const idGen = createIdGen(clock, seededEntropy(73))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
      })
      const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
      const scope: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system", component: "scheduler" },
        requestId: "req-maint",
      }

      try {
        const types = ["retention.sweep", "blobs.gc", "index.reconcile", "upload.gc", "backup.run"]
        const day1 = "2026-12-24T02:00:00.000Z"
        const day2 = "2026-12-25T02:00:00.000Z"

        for (const type of types) {
          const k1 = maintenanceJobKey(type, day1)
          expect(k1).toBe(`${type}:${day1}`)

          const first = await queue.enqueue(scope, { type, idempotencyKey: k1, payloadJson: "{}" })
          expect(first.created).toBe(true)

          // Duplicate within the same occurrence dedups
          const dup = await queue.enqueue(scope, { type, idempotencyKey: k1, payloadJson: "{}" })
          expect(dup.created).toBe(false)
          expect(dup.job.id).toBe(first.job.id)

          const claimed = await queue.claim("w1", [type], 60_000)
          expect(claimed?.id).toBe(first.job.id)
          expect(await queue.complete(first.job.id, "w1", 1, { ok: true })).toBe(true)
        }

        // Advance clock to day 2 -> each maintenance job creates a new row
        nowMs = Date.parse(day2)
        for (const type of types) {
          const k2 = maintenanceJobKey(type, day2)
          const second = await queue.enqueue(scope, { type, idempotencyKey: k2, payloadJson: "{}" })
          expect(second.created).toBe(true)
        }
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-23: start runs every registered web-start hook once the web child is ready", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-web-hooks-"))
    try {
      const hookUrls: string[] = []
      const sup = await runStartSupervisor({
        dataRoot: tmp,
        role: "web",
        host: "127.0.0.1",
        port: 39123,
        webStartHooks: [
          ({ url }) => {
            hookUrls.push(`hook1:${url}`)
          },
          ({ url }) => {
            hookUrls.push(`hook2:${url}`)
          },
        ],
        spawnWeb: () => ({
          command: process.execPath,
          args: ["-e", "process.stdout.write('READY\\n'); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"],
        }),
        waitForWebReady: () => Promise.resolve(),
      })

      try {
        expect(hookUrls).toEqual([
          "hook1:http://127.0.0.1:39123",
          "hook2:http://127.0.0.1:39123",
        ])
      } finally {
        await sup.shutdown("SIGTERM")
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
