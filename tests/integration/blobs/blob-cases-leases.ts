import { existsSync, readFileSync } from "node:fs"

import { expect } from "vitest"

import { blobObjectPath } from "../../../core/adapters/blob-fs"
import {
  BlobsLeaseTimeoutError,
  createLeaseCoordinator,
  docLeaseName,
  jobLeaseOwner,
} from "../../../core/adapters/queue-sqlite"
import {
  createBlobFixture,
  MIME_PDF,
  MIME_TXT,
  mustAcquire,
  sha256Hex,
} from "./blob-fixture"

export async function caseLeaseWaitTimeoutUnchangedAttempts(): Promise<void> {
  const fx = await createBlobFixture({ seed: 115 })
  try {
    await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_backup:1", ttlMs: 600_000 })
    const enq = await fx.queue.enqueue(fx.scope, {
      type: "ingest.extract_version",
      idempotencyKey: "extract:wait",
      payloadJson: "{}",
      maxAttempts: 5,
    })
    const claimed = await fx.queue.claim("w1", ["ingest.extract_version"], 60_000)
    if (!claimed) throw new Error("expected claimed job")

    const sleeps: number[] = []
    const coord = createLeaseCoordinator({
      leases: fx.leases,
      clock: fx.clock,
      ttlMs: 60_000,
      maxWaitMs: 300_000,
      random: () => 0.5,
      sleep: (ms) => { sleeps.push(ms); fx.advanceMs(ms); return Promise.resolve() },
    })

    await expect(
      coord.withLease({ name: "blobs", ownerId: jobLeaseOwner(claimed.id, claimed.attempts) }, () => Promise.resolve()),
    ).rejects.toThrow(BlobsLeaseTimeoutError)
    expect(sleeps.slice(0, 6)).toEqual([250, 500, 1000, 2000, 4000, 5000])

    expect(
      await fx.queue.fail(claimed.id, "w1", claimed.attempts, { code: "blobs_lease_timeout", message: "timeout", retryable: true }),
    ).toBe("retry")
    const row = await fx.store.read.jobs.get(fx.scope, enq.job.id)
    expect(row?.state).toBe("queued")
    expect(row?.attempts).toBe(0)
  } finally {
    fx.cleanup()
  }
}

export async function caseHolderRenewsPastThirdOfTtl(): Promise<void> {
  const events: { readonly action: string; readonly epoch: number }[] = []
  const fx = await createBlobFixture({ seed: 116, onLeaseEvent: (e) => { events.push({ action: e.action, epoch: e.epoch }) } })
  try {
    const coord = createLeaseCoordinator({ leases: fx.leases, clock: fx.clock, ttlMs: 60_000, maxWaitMs: 5_000 })
    await coord.withLease({ name: "blobs", ownerId: "job_16:1" }, async (handle, renewIfNeeded) => {
      fx.advanceMs(15_000)
      expect(await renewIfNeeded()).toBe(true)
      expect(events.filter((e) => e.action === "renew")).toHaveLength(0)

      fx.advanceMs(10_000)
      expect(await renewIfNeeded()).toBe(true)
      const renewals = events.filter((e) => e.action === "renew")
      expect(renewals).toHaveLength(1)
      expect(renewals[0].epoch).toBe(handle.epoch)

      const row = fx.store.writer.readOnly((db) =>
        db.prepare("select epoch, expires_at from lease where name = 'blobs'").get(),
      ) as { readonly epoch: number; readonly expires_at: string }
      expect(row.epoch).toBe(handle.epoch)
      expect(Date.parse(row.expires_at)).toBe(fx.nowMs() + 60_000)
    })
  } finally {
    fx.cleanup()
  }
}

export async function caseNestedHoldsAndWaitingJobRenewsDocLease(): Promise<void> {
  const events: { readonly action: string; readonly name: string; readonly ownerId: string }[] = []
  const fx = await createBlobFixture({ seed: 117, onLeaseEvent: (e) => { events.push(e) } })
  try {
    const coord = createLeaseCoordinator({
      leases: fx.leases,
      clock: fx.clock,
      ttlMs: 30_000,
      maxWaitMs: 60_000,
      random: () => 0.5,
      sleep: (ms) => { fx.advanceMs(ms); return Promise.resolve() },
    })

    const owner1 = jobLeaseOwner("job_17", 1)
    await coord.withLease({ name: "blobs", ownerId: owner1, reentrant: true }, async (outer) => {
      await Promise.all(
        [0, 1, 2, 3, 4].map((i) =>
          coord.withLease({ name: "blobs", ownerId: owner1, reentrant: true }, async (inner) => {
            expect(inner.epoch).toBe(outer.epoch)
            await fx.blobs.put(fx.scope, inner, new TextEncoder().encode(`page-${String(i)}`), { mime: "image/png", maxBytes: 1024 })
          }),
        ),
      )
    })
    expect(events.filter((e) => e.action === "acquire" && e.name === "blobs" && e.ownerId === owner1)).toHaveLength(1)

    const docName = docLeaseName(fx.scope.workspaceId, fx.idGen.next("doc"))
    const holder = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_holder:1", ttlMs: 2_000 })
    const waiterOwner = jobLeaseOwner("job_waiter", 1)
    const docHandle = await mustAcquire(fx.leases, { name: docName, ownerId: waiterOwner, ttlMs: 1_500 })
    let docRenewals = 0
    await coord.withLease(
      {
        name: "blobs",
        ownerId: waiterOwner,
        onWaitingTick: async () => {
          if (await fx.leases.renew(docName, waiterOwner, docHandle.epoch, 1_500)) docRenewals += 1
        },
      },
      (acquired) => {
        expect(acquired.epoch).toBeGreaterThan(holder.epoch)
        return Promise.resolve()
      },
    )
    expect(docRenewals).toBeGreaterThanOrEqual(1)
  } finally {
    fx.cleanup()
  }
}

export async function caseLeaseOwnerIsJobAttemptNotWorker(): Promise<void> {
  const fx = await createBlobFixture({ seed: 118 })
  try {
    const coord = createLeaseCoordinator({
      leases: fx.leases,
      clock: fx.clock,
      ttlMs: 60_000,
      maxWaitMs: 5_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 15))),
    })
    let releaseY!: () => void
    const holdY = new Promise<void>((r) => { releaseY = r })
    let yEntered!: () => void
    const yEnteredP = new Promise<void>((r) => { yEntered = r })
    let xAcquired = false

    const pY = coord.withLease({ name: "blobs", ownerId: jobLeaseOwner("job_Y", 1) }, async () => {
      yEntered()
      await holdY
    })
    await yEnteredP

    const pX = coord.withLease({ name: "blobs", ownerId: jobLeaseOwner("job_X", 1) }, () => {
      xAcquired = true
      return Promise.resolve()
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(xAcquired).toBe(false)

    releaseY()
    await Promise.all([pY, pX])
    expect(xAcquired).toBe(true)

    await coord.withLease({ name: "blobs", ownerId: "job_gc:1", reentrant: false }, async () => {
      expect(coord.activeDepth("blobs", "job_gc:1")).toBe(0)
      expect(await fx.leases.acquire("blobs", "job_gc:1", 60_000)).toBeNull()
    })
  } finally {
    fx.cleanup()
  }
}

export async function caseCrashBetweenRowInsertAndRename(): Promise<void> {
  let crashBetween = true
  const fx = await createBlobFixture({
    seed: 119,
    hooks: {
      afterRowInsertBeforeRename: () => {
        if (crashBetween) throw new Error("simulated-crash-after-row-insert")
      },
    },
  })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_19:1" })
    const bytes = new TextEncoder().encode("row-before-rename-bytes")
    const hash = sha256Hex(bytes)

    await expect(fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_PDF, maxBytes: 1024 })).rejects.toThrow(
      "simulated-crash-after-row-insert",
    )
    const row = fx.store.writer.readOnly((db) =>
      db.prepare("select sha256 from blob where workspace_id = ? and sha256 = ?").get(fx.scope.workspaceId, hash),
    )
    expect(row).toEqual({ sha256: hash })
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, hash))).toBe(false)

    crashBetween = false
    const ref = await fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_PDF, maxBytes: 1024 })
    expect(ref.sha256).toBe(hash)
    expect(readFileSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, hash))).toEqual(Buffer.from(bytes))
  } finally {
    fx.cleanup()
  }
}

export async function caseParkedUnitOfWorkNonBlockingWrites(): Promise<void> {
  const fx = await createBlobFixture({ seed: 120 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_20:1" })
    const ref = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("parked"), { mime: MIME_TXT, maxBytes: 1024 })
    await fx.queue.enqueue(fx.scope, { type: "ingest.preflight", idempotencyKey: "parked:1", payloadJson: "{}" })
    const claimed = await fx.queue.claim("w1", ["ingest.preflight"], 60_000)
    if (!claimed) throw new Error("expected claimed job")

    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 20)
    let releaseUow!: () => void
    const parkUow = new Promise<void>((r) => { releaseUow = r })
    const uowP = fx.store
      .unitOfWork(fx.scope, async (tx) => {
        await tx.sources.create(fx.scope, { kind: "upload", name: "rolled-back", configJson: "{}" })
        await parkUow
        throw new Error("rollback-uow")
      })
      .catch(() => "rolled-back")

    await new Promise((r) => setTimeout(r, 15))
    const pRenew = fx.leases.renew("blobs", lease.ownerId, lease.epoch, 60_000)
    const pHb = fx.queue.heartbeat(claimed.id, "w1", claimed.attempts)
    const pDel = fx.blobs.deleteUnreferenced(lease, [ref.sha256])

    await new Promise((r) => setTimeout(r, 70))
    expect(ticks).toBeGreaterThanOrEqual(2)
    releaseUow()
    expect(await uowP).toBe("rolled-back")
    expect(await pRenew).toBe(true)
    expect(await pHb).toBe("ok")
    expect((await pDel).deleted).toBe(1)
    clearInterval(timer)
    expect(await fx.store.read.sources.list(fx.scope)).toEqual([])
  } finally {
    fx.cleanup()
  }
}
