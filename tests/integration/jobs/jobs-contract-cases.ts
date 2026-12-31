import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { expect } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { LeaseLostError } from "../../../core/application/ports/lease"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import {
  createSqliteJobQueue,
  createSqliteLeaseStore,
  indexVersionKey,
  manualRetryKey,
  restoreIndexKey,
} from "../../../core/adapters/queue-sqlite"

const PREFLIGHT_TYPE = "ingest.preflight"
const PURGE_COMPACT_TYPE = "purge.compact"
const INDEX_KEYWORD_TYPE = "index.keyword"
const EXTRACT_TYPE = "ingest.extract_version"
const WORKER_1 = "w1"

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

export async function createSqliteQueueFixture(seed = 61) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-jobs-contract-"))
  let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
  const clock = { now: () => new Date(nowMs) }
  const idGen = createIdGen(clock, seededEntropy(seed))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const store = createSqliteCatalogStore({
    dbPath: prep.catalogPath,
    clock,
    idGen,
    role: "worker",
    busyTimeoutMs: 5_000,
  })
  const queue = createSqliteJobQueue({
    writer: store.writer,
    clock,
    idGen,
    defaultLeaseMs: 60_000,
    maxRunningPerWorkspace: 2,
  })
  const leases = createSqliteLeaseStore({ writer: store.writer, clock })
  const scope: WorkspaceScope = {
    workspaceId: prep.defaultWorkspaceId,
    actor: { kind: "system", component: "test" },
    requestId: "req-jobs-contract",
  }

  return {
    store,
    queue,
    leases,
    scope,
    clock,
    idGen,
    advanceMs: (ms: number) => { nowMs += ms },
    cleanup: () => {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
}

export async function runTxJobsEnqueueCase(): Promise<void> {
  const fx = await createSqliteQueueFixture(62)
  try {
    await expect(
      fx.store.unitOfWork(fx.scope, async (tx) => {
        const enq = await tx.jobs.enqueue({
          type: PREFLIGHT_TYPE,
          idempotencyKey: "preflight:rb",
          payloadJson: "{}",
        })
        expect(enq.created).toBe(true)
        throw new Error("rollback-me")
      }),
    ).rejects.toThrow("rollback-me")

    expect(await fx.queue.claim(WORKER_1, [PREFLIGHT_TYPE], 60_000)).toBeNull()

    const committed = await fx.store.unitOfWork(fx.scope, async (tx) => {
      const enq = await tx.jobs.enqueue({
        type: PREFLIGHT_TYPE,
        idempotencyKey: "preflight:ok",
        payloadJson: '{"ok":true}',
      })
      return enq.job
    })

    const claimed = await fx.queue.claim(WORKER_1, [PREFLIGHT_TYPE], 60_000)
    expect(claimed?.id).toBe(committed.id)
    expect(claimed?.payloadJson).toBe('{"ok":true}')
  } finally {
    fx.cleanup()
  }
}

async function verifyPurgeCompactReenqueues(
  fx: Awaited<ReturnType<typeof createSqliteQueueFixture>>,
): Promise<void> {
  const pc1 = await fx.queue.enqueuePurgeCompact(fx.scope, "{}")
  expect(pc1.created).toBe(true)
  const pcDup = await fx.queue.enqueuePurgeCompact(fx.scope, "{}")
  expect(pcDup.created).toBe(false)
  expect(pcDup.job.id).toBe(pc1.job.id)

  const c1 = await fx.queue.claim(WORKER_1, [PURGE_COMPACT_TYPE], 60_000)
  expect(c1?.id).toBe(pc1.job.id)
  const pcWhileLeased = await fx.queue.enqueuePurgeCompact(fx.scope, "{}")
  expect(pcWhileLeased.created).toBe(true)
  expect((await fx.queue.enqueuePurgeCompact(fx.scope, "{}")).created).toBe(false)

  expect(
    await fx.queue.fail(pc1.job.id, WORKER_1, 1, { code: "err", message: "perm", retryable: false }),
  ).toBe("failed")
  await fx.queue.claim(WORKER_1, [PURGE_COMPACT_TYPE], 60_000)
  await fx.store.writer.write((db) => {
    db.prepare("update job set attempts = max_attempts where id = ?").run(pcWhileLeased.job.id)
  })
  expect(
    await fx.queue.fail(pcWhileLeased.job.id, WORKER_1, pcWhileLeased.job.maxAttempts, {
      code: "err",
      message: "exhausted",
      retryable: true,
    }),
  ).toBe("dead")

  const pc3 = await fx.queue.enqueuePurgeCompact(fx.scope, "{}")
  expect(pc3.created).toBe(true)
  await fx.store.writer.write((db) => {
    db.prepare("update job set state = 'canceled', finished_at = ? where id = ?").run(
      fx.clock.now().toISOString(),
      pc3.job.id,
    )
  })
  const pc4 = await fx.queue.enqueuePurgeCompact(fx.scope, "{}")
  expect(pc4.created).toBe(true)
  expect(new Set([pc1.job.id, pcWhileLeased.job.id, pc3.job.id, pc4.job.id]).size).toBe(4)
}

export async function runReenqueueAfterTerminalCase(): Promise<void> {
  const fx = await createSqliteQueueFixture(63)
  try {
    await verifyPurgeCompactReenqueues(fx)

    const dvId = fx.idGen.next("dv")
    const audId = fx.idGen.next("aud")
    const pubIdx = await fx.queue.enqueue(fx.scope, {
      type: INDEX_KEYWORD_TYPE,
      idempotencyKey: indexVersionKey(INDEX_KEYWORD_TYPE, dvId, 1),
      payloadJson: "{}",
    })
    expect(pubIdx.created).toBe(true)
    const pubClaimed = await fx.queue.claim(WORKER_1, [INDEX_KEYWORD_TYPE], 60_000)
    if (!pubClaimed) throw new Error("expected claimed index job")
    expect(await fx.queue.complete(pubClaimed.id, WORKER_1, 1, { ok: true })).toBe(true)

    const restoreIdx = await fx.queue.enqueue(fx.scope, {
      type: INDEX_KEYWORD_TYPE,
      idempotencyKey: restoreIndexKey(INDEX_KEYWORD_TYPE, dvId, audId),
      payloadJson: "{}",
    })
    expect(restoreIdx.created).toBe(true)
    expect(restoreIdx.job.id).not.toBe(pubIdx.job.id)

    const orig = await fx.queue.enqueue(fx.scope, {
      type: EXTRACT_TYPE,
      idempotencyKey: `extract:${dvId}`,
      payloadJson: "{}",
    })
    expect(orig.created).toBe(true)
    expect(
      (await fx.queue.enqueue(fx.scope, { type: EXTRACT_TYPE, idempotencyKey: `extract:${dvId}`, payloadJson: "{}" }))
        .created,
    ).toBe(false)
    const retry1 = await fx.queue.enqueue(fx.scope, {
      type: EXTRACT_TYPE,
      idempotencyKey: manualRetryKey(`extract:${dvId}`, 1),
      payloadJson: "{}",
    })
    expect(retry1.created).toBe(true)
  } finally {
    fx.cleanup()
  }
}

export async function runExpiredLeaseFencingCase(): Promise<void> {
  const fx = await createSqliteQueueFixture(64)
  try {
    const enq = await fx.queue.enqueue(fx.scope, {
      type: PREFLIGHT_TYPE,
      idempotencyKey: "preflight:expire",
      payloadJson: "{}",
      maxAttempts: 2,
    })
    expect((await fx.queue.claim("worker-a", [PREFLIGHT_TYPE], 10_000))?.attempts).toBe(1)

    fx.advanceMs(15_000)
    expect(await fx.queue.reapExpired()).toBe(1)
    expect(await fx.queue.heartbeat(enq.job.id, "worker-a", 1)).toBe("lost")
    expect(await fx.queue.complete(enq.job.id, "worker-a", 1, { stale: true })).toBe(false)

    expect((await fx.queue.claim("worker-b", [PREFLIGHT_TYPE], 10_000))?.attempts).toBe(2)
    expect(await fx.queue.heartbeat(enq.job.id, "worker-a", 1)).toBe("lost")
    expect(await fx.queue.complete(enq.job.id, "worker-a", 1, { stale: true })).toBe(false)

    fx.advanceMs(15_000)
    expect(await fx.queue.reapExpired()).toBe(1)
    const deadRow = await fx.store.read.jobs.get(fx.scope, enq.job.id)
    expect(deadRow?.state).toBe("dead")
    expect(deadRow?.attempts).toBe(2)
    expect(deadRow?.resultJson).toBeNull()

    const lease1 = await fx.leases.acquire("doc:test:1", "job_1:1", 10_000)
    if (!lease1) throw new Error("expected lease1")
    fx.advanceMs(15_000)
    expect((await fx.leases.acquire("doc:test:1", "job_2:1", 10_000))?.epoch).toBe(2)

    await expect(
      fx.store.unitOfWork(fx.scope, async (tx) => {
        await tx.lease.checkEpoch("doc:test:1", lease1.epoch)
        await tx.sources.create(fx.scope, { kind: "upload", name: "nope", configJson: "{}" })
      }),
    ).rejects.toThrow(LeaseLostError)
    expect(await fx.store.read.sources.list(fx.scope)).toEqual([])
  } finally {
    fx.cleanup()
  }
}
