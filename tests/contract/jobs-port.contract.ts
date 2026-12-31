import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../core/application/ports/catalog"
import type { JobQueue } from "../../core/application/ports/jobs"
import { createIdGen, type EntropySource } from "../../core/domain/ids"
import { createMemoryJobQueue } from "../../core/adapters/jobs-memory"

export interface JobQueueContractFixture {
  readonly queue: JobQueue
  readonly scope: WorkspaceScope
  readonly advanceMs: (ms: number) => void
  readonly cleanup: () => Promise<void> | void
}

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

export function runJobQueuePortContract(
  suiteName: string,
  createFixture: () => Promise<JobQueueContractFixture>,
): void {
  describe(`JobQueue port contract (${suiteName})`, () => {
    it("AC-18: enqueue with an existing (type, key) returns the existing job", async () => {
      const fx = await createFixture()
      try {
        const first = await fx.queue.enqueue(fx.scope, {
          type: "ingest.preflight",
          idempotencyKey: "preflight:doc_1",
          payloadJson: '{"a":1}',
        })
        expect(first.created).toBe(true)

        const dup = await fx.queue.enqueue(fx.scope, {
          type: "ingest.preflight",
          idempotencyKey: "preflight:doc_1",
          payloadJson: '{"a":2}',
        })
        expect(dup.created).toBe(false)
        expect(dup.job.id).toBe(first.job.id)

        const claimed = await fx.queue.claim("worker-1", ["ingest.preflight"], 60_000)
        expect(claimed).not.toBeNull()
        expect(claimed?.id).toBe(first.job.id)
        expect(claimed?.attempts).toBe(1)

        const hb = await fx.queue.heartbeat(first.job.id, "worker-1", 1)
        expect(hb).toBe("ok")

        const done = await fx.queue.complete(first.job.id, "worker-1", 1, { ok: true })
        expect(done).toBe(true)

        // Stale attempt complete returns false
        const stale = await fx.queue.complete(first.job.id, "worker-1", 1, { ok: true })
        expect(stale).toBe(false)
      } finally {
        await fx.cleanup()
      }
    })
  })
}

runJobQueuePortContract("jobs-memory", () => {
  let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
  const clock = { now: () => new Date(nowMs) }
  const idGen = createIdGen(clock, seededEntropy(55))
  const queue = createMemoryJobQueue({ clock, idGen })
  const scope: WorkspaceScope = {
    workspaceId: idGen.next("ws"),
    actor: { kind: "system", component: "test" },
    requestId: "req-jobs",
  }
  return Promise.resolve({
    queue,
    scope,
    advanceMs: (ms: number) => {
      nowMs += ms
    },
    cleanup: () => Promise.resolve(),
  })
})
