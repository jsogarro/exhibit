import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteJobQueue, priorityForJobType } from "../../../core/adapters/queue-sqlite"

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

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

describe("worker retry ladder, priority classes, and per-workspace cap", () => {
  it("AC-21: retries follow 30 s / 2 m / 10 m / 1 h ±20 %; permanent errors do not retry", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-retry-"))
    try {
      let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
      const clock = { now: () => new Date(nowMs) }
      const idGen = createIdGen(clock, seededEntropy(71))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
      })
      const queue = createSqliteJobQueue({
        writer: store.writer,
        clock,
        idGen,
        random: seededRandom(12345),
      })
      const scope: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system", component: "test" },
        requestId: "req-retry",
      }

      try {
        // Retryable job through all 4 retry delays, then dead on attempt 5
        const enq = await queue.enqueue(scope, {
          type: "ingest.extract_version",
          idempotencyKey: "retry:ladder",
          payloadJson: "{}",
          maxAttempts: 5,
        })

        const expectedBases = [30_000, 120_000, 600_000, 3_600_000]
        const runRetryStep = async (attempt: number, base: number): Promise<void> => {
          const claimed = await queue.claim("w1", ["ingest.extract_version"], 60_000)
          expect(claimed?.id).toBe(enq.job.id)
          expect(claimed?.attempts).toBe(attempt)
          const failAt = nowMs
          const outcome = await queue.fail(enq.job.id, "w1", attempt, {
            code: "upstream_500",
            message: "transient",
            retryable: true,
          })
          expect(outcome).toBe("retry")
          const row = await store.read.jobs.get(scope, enq.job.id)
          if (!row) throw new Error("expected job row")
          expect(row.state).toBe("queued")
          const delayMs = Date.parse(row.runAfter) - failAt
          expect(delayMs).toBeGreaterThanOrEqual(Math.floor(base * 0.8))
          expect(delayMs).toBeLessThanOrEqual(Math.ceil(base * 1.2))
          nowMs = Date.parse(row.runAfter)
        }
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          await runRetryStep(attempt, expectedBases[attempt - 1])
        }

        // Attempt 5 fails -> dead
        const last = await queue.claim("w1", ["ingest.extract_version"], 60_000)
        expect(last?.attempts).toBe(5)
        expect(
          await queue.fail(enq.job.id, "w1", 5, {
            code: "upstream_500",
            message: "still failing",
            retryable: true,
          }),
        ).toBe("dead")
        expect((await store.read.jobs.get(scope, enq.job.id))?.state).toBe("dead")

        // Permanent error does not retry
        const perm = await queue.enqueue(scope, {
          type: "ingest.preflight",
          idempotencyKey: "retry:perm",
          payloadJson: "{}",
          maxAttempts: 5,
        })
        const permClaimed = await queue.claim("w1", ["ingest.preflight"], 60_000)
        expect(permClaimed?.id).toBe(perm.job.id)
        expect(
          await queue.fail(perm.job.id, "w1", 1, {
            code: "pdf_encrypted",
            message: "encrypted",
            retryable: false,
          }),
        ).toBe("failed")
        const permRow = await store.read.jobs.get(scope, perm.job.id)
        expect(permRow?.state).toBe("failed")
        expect(permRow?.attempts).toBe(1)
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-21: interactive claims before ingest before maintenance; a workspace never exceeds its running cap", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-priority-"))
    try {
      const nowMs = Date.parse("2026-12-24T12:00:00.000Z")
      const clock = { now: () => new Date(nowMs) }
      const idGen = createIdGen(clock, seededEntropy(72))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
      })
      const queue = createSqliteJobQueue({
        writer: store.writer,
        clock,
        idGen,
        maxRunningPerWorkspace: 2,
      })

      try {
        const wsA = prep.defaultWorkspaceId
        const wsB = await store.createWorkspace({
          slug: "ws-b",
          name: "Workspace B",
          ownerId: prep.localUserId,
        })
        const scopeA: WorkspaceScope = {
          workspaceId: wsA,
          actor: { kind: "system", component: "test" },
          requestId: "req-a",
        }
        const scopeB: WorkspaceScope = {
          workspaceId: wsB,
          actor: { kind: "system", component: "test" },
          requestId: "req-b",
        }

        // Enqueue maintenance, ingest, interactive in reverse order in wsA
        const maint = await queue.enqueue(scopeA, {
          type: "blobs.gc",
          idempotencyKey: "blobs.gc:1",
          payloadJson: "{}",
        })
        const ingest = await queue.enqueue(scopeA, {
          type: "ingest.extract_version",
          idempotencyKey: "extract:1",
          payloadJson: "{}",
        })
        const interactive = await queue.enqueue(scopeA, {
          type: "ingest.publish_version",
          idempotencyKey: "publish:1",
          payloadJson: "{}",
        })
        expect(priorityForJobType("ingest.publish_version")).toBeGreaterThan(
          priorityForJobType("ingest.extract_version"),
        )
        expect(priorityForJobType("ingest.extract_version")).toBeGreaterThan(
          priorityForJobType("blobs.gc"),
        )

        const allTypes = ["blobs.gc", "ingest.extract_version", "ingest.publish_version"]
        // Claim 1 -> interactive
        const first = await queue.claim("w1", allTypes, 60_000)
        expect(first?.id).toBe(interactive.job.id)
        // Claim 2 -> ingest (now wsA has 2 running jobs, hitting cap = 2)
        const second = await queue.claim("w1", allTypes, 60_000)
        expect(second?.id).toBe(ingest.job.id)

        // Claim 3 -> null because wsA is at cap 2 even though maint is queued
        expect(await queue.claim("w1", allTypes, 60_000)).toBeNull()

        // Enqueue a maintenance job in wsB -> claimable because wsB has 0 running
        const maintB = await queue.enqueue(scopeB, {
          type: "blobs.gc",
          idempotencyKey: "blobs.gc:b1",
          payloadJson: "{}",
        })
        const third = await queue.claim("w1", allTypes, 60_000)
        expect(third?.id).toBe(maintB.job.id)

        // Complete one job in wsA -> wsA's maintenance job becomes claimable
        if (!first) throw new Error("expected first job")
        expect(await queue.complete(first.id, "w1", 1, {})).toBe(true)
        const fourth = await queue.claim("w1", allTypes, 60_000)
        expect(fourth?.id).toBe(maint.job.id)
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
