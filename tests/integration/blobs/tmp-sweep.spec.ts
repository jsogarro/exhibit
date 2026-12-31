import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runBlobsGc } from "../../../core/application/blobs/gc"
import { openDataRoot } from "../../../core/application/dataroot"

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

describe("tmp/<job>/ directory sweep", () => {
  it("AC-14: startup and blobs.gc remove tmp/<job>/ dirs of terminal or missing jobs", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-tmpsweep-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(131))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
      })
      const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
      const leases = createSqliteLeaseStore({ writer: store.writer, clock })
      const blobs = createFsBlobStore({ dataRoot: tmp, writer: store.writer, clock, role: "worker" })
      const scope: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system", component: "test" },
        requestId: "req-tmp",
      }

      try {
        const runningJob = await queue.enqueue(scope, {
          type: "ingest.extract_version",
          idempotencyKey: "run:1",
          payloadJson: "{}",
        })
        await queue.claim("w1", ["ingest.extract_version"], 60_000)

        const doneJob = await queue.enqueue(scope, {
          type: "ingest.preflight",
          idempotencyKey: "done:1",
          payloadJson: "{}",
        })
        await queue.claim("w1", ["ingest.preflight"], 60_000)
        await queue.complete(doneJob.job.id, "w1", 1, { ok: true })

        const missingJobId = "job_01ARZ3NDEKTSV4RRFFQ69G5FZZ"
        const runningDir = path.join(tmp, "tmp", runningJob.job.id)
        const doneDir = path.join(tmp, "tmp", doneJob.job.id)
        const missingDir = path.join(tmp, "tmp", missingJobId)
        for (const d of [runningDir, doneDir, missingDir]) {
          mkdirSync(d, { recursive: true })
          writeFileSync(path.join(d, "partial.tmp"), "data", "utf8")
        }

        // 1. Startup (openDataRoot) sweeps terminal and missing job dirs, leaves running job dir
        const opened = await openDataRoot(tmp, {
          catalogFiles: createSqliteCatalogFiles(),
          disk: {
            freeBytes: () => Promise.resolve(10_000_000_000),
            readMountTable: () => Promise.resolve(null),
          },
          prepare: (root) => prepareDataRoot(root, { clock, idGen }),
          isJobActive: (id) => queue.isJobActive(id),
        })
        expect(opened.sweptTmpDirs).toContain(doneJob.job.id)
        expect(opened.sweptTmpDirs).toContain(missingJobId)
        expect(existsSync(runningDir)).toBe(true)
        expect(existsSync(doneDir)).toBe(false)
        expect(existsSync(missingDir)).toBe(false)

        // 2. blobs.gc also sweeps newly abandoned tmp/<job>/ dirs while keeping active ones
        const crashedDir = path.join(tmp, "tmp", "job_01ARZ3NDEKTSV4RRFFQ69G5FAA")
        mkdirSync(crashedDir, { recursive: true })
        writeFileSync(path.join(crashedDir, "chunk.tmp"), "leftover", "utf8")

        const gcRes = await runBlobsGc({
          blobs,
          leases,
          clock,
          ownerId: "job_gc_tmp:1",
          leaseTtlMs: 60_000,
          maxWaitMs: 5_000,
          dataRoot: tmp,
          isJobActive: (id) => queue.isJobActive(id),
          listTombstoneHashes: () => blobs.listTombstoneBlobHashes(),
        })
        expect(gcRes.tmpDirsRemoved).toContain("job_01ARZ3NDEKTSV4RRFFQ69G5FAA")
        expect(existsSync(crashedDir)).toBe(false)
        expect(existsSync(runningDir)).toBe(true)
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
