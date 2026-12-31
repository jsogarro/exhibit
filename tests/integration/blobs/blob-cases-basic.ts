import { existsSync, writeFileSync } from "node:fs"

import { expect } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { LeaseLostError, LeaseRequiredError } from "../../../core/application/ports/lease"
import {
  BlobCorruptError,
  BlobHashMismatchError,
  BlobTooLargeError,
  blobObjectPath,
  createFsBlobStore,
} from "../../../core/adapters/blob-fs"
import { createLeaseCoordinator } from "../../../core/adapters/queue-sqlite"
import {
  createBlobFixture,
  MIME_BIN,
  MIME_PDF,
  MIME_TXT,
  mustAcquire,
  readStreamAll,
  sha256Hex,
} from "./blob-fixture"

export async function casePutIdempotentAndVerified(): Promise<void> {
  const fx = await createBlobFixture({ seed: 101 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_1:1" })
    const bytes = new TextEncoder().encode("hello chart-search blob")
    const expected = sha256Hex(bytes)

    const ref1 = await fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_BIN, maxBytes: 1024, expectedSha256: expected })
    const ref2 = await fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_BIN, maxBytes: 1024, expectedSha256: expected })
    expect(ref1).toEqual(ref2)
    expect(ref1.sha256).toBe(expected)

    await expect(
      fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_BIN, maxBytes: 1024, expectedSha256: "0".repeat(64) }),
    ).rejects.toThrow(BlobHashMismatchError)
    await expect(fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_BIN, maxBytes: 5 })).rejects.toThrow(BlobTooLargeError)

    expect(await readStreamAll(await fx.blobs.get(fx.scope, ref1, { verify: true }))).toEqual(bytes)
    writeFileSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, ref1.sha256), "corrupted", "utf8")
    await expect(readStreamAll(await fx.blobs.get(fx.scope, ref1, { verify: true }))).rejects.toThrow(BlobCorruptError)
  } finally {
    fx.cleanup()
  }
}

export async function caseNoPartialObjectUnderCrash(): Promise<void> {
  let crashNow = true
  const fx = await createBlobFixture({
    seed: 102,
    hooks: {
      afterTmpWriteBeforeRename: () => {
        if (crashNow) throw new Error("simulated-crash-before-rename")
      },
    },
  })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_2:1" })
    const bytes = new Uint8Array(4096).fill(0x42)
    const hash = sha256Hex(bytes)

    await expect(fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_PDF, maxBytes: 10_000 })).rejects.toThrow(
      "simulated-crash-before-rename",
    )
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, hash))).toBe(false)
    expect(await fx.blobs.exists(fx.scope, hash)).toBe(false)

    crashNow = false
    const ref = await fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_PDF, maxBytes: 10_000 })
    expect(await readStreamAll(await fx.blobs.get(fx.scope, ref, { verify: true }))).toEqual(bytes)
  } finally {
    fx.cleanup()
  }
}

export async function caseTwoWorkspacesAndRangeReads(): Promise<void> {
  const fx = await createBlobFixture({ seed: 103 })
  try {
    const wsB = await fx.store.createWorkspace({ slug: "ws-b", name: "WS B", ownerId: fx.prep.localUserId })
    const scopeB: WorkspaceScope = { ...fx.scope, workspaceId: wsB }
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_3:1" })
    const bytes = new TextEncoder().encode("0123456789abcdef")

    const refA = await fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_TXT, maxBytes: 1024 })
    const refB = await fx.blobs.put(scopeB, lease, bytes, { mime: MIME_TXT, maxBytes: 1024 })
    const pathA = blobObjectPath(fx.tmp, fx.scope.workspaceId, refA.sha256)
    const pathB = blobObjectPath(fx.tmp, scopeB.workspaceId, refB.sha256)
    expect(pathA).not.toBe(pathB)
    expect(existsSync(pathA) && existsSync(pathB)).toBe(true)

    const slice = await readStreamAll(await fx.blobs.get(fx.scope, refA, { range: { start: 4, end: 9 } }))
    expect(new TextDecoder().decode(slice)).toBe("456789")
  } finally {
    fx.cleanup()
  }
}

export async function caseWebRolePutForbiddenRangeAllowed(): Promise<void> {
  const fx = await createBlobFixture({ seed: 104, role: "worker" })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_4:1" })
    const bytes = new TextEncoder().encode("ABCDEFGHIJ")
    const ref = await fx.blobs.put(fx.scope, lease, bytes, { mime: MIME_TXT, maxBytes: 1024 })
    const stale = { name: "blobs", ownerId: "job_4:1", epoch: 999, expiresAt: "2026-12-25T00:00:00.000Z" }

    await expect(fx.blobs.put(fx.scope, stale, bytes, { mime: MIME_TXT, maxBytes: 1024 })).rejects.toThrow(LeaseRequiredError)
    await expect(fx.blobs.deleteUnreferenced(stale)).rejects.toThrow(LeaseRequiredError)

    const webBlobs = createFsBlobStore({ dataRoot: fx.tmp, writer: fx.store.writer, clock: fx.clock, role: "web" })
    await expect(webBlobs.put(fx.scope, lease, bytes, { mime: MIME_TXT, maxBytes: 1024 })).rejects.toThrow(LeaseRequiredError)
    await expect(webBlobs.deleteUnreferenced(lease, [ref.sha256])).rejects.toThrow(LeaseRequiredError)

    const range = await readStreamAll(await webBlobs.get(fx.scope, ref, { range: { start: 2, end: 5 } }))
    expect(new TextDecoder().decode(range)).toBe("CDEF")
  } finally {
    fx.cleanup()
  }
}

export async function caseLapsedLeaseCommitRefusedAndReputs(): Promise<void> {
  const fx = await createBlobFixture({ seed: 105 })
  try {
    const lease1 = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_5:1", ttlMs: 10_000 })
    const bytes = new TextEncoder().encode("%PDF-1.7 test")
    const ref = await fx.blobs.put(fx.scope, lease1, bytes, { mime: MIME_PDF, maxBytes: 1024 })

    fx.advanceMs(15_000)
    const gcLease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_gc:1", ttlMs: 10_000 })
    expect((await fx.blobs.deleteUnreferenced(gcLease, [ref.sha256])).deleted).toBe(1)
    await fx.leases.release("blobs", gcLease.ownerId, gcLease.epoch)

    const src = await fx.store.unitOfWork(fx.scope, (tx) => tx.sources.create(fx.scope, { kind: "upload", name: "u", configJson: "{}" }))
    const doc = await fx.store.unitOfWork(fx.scope, (tx) => tx.documents.upsertByLocator(fx.scope, { sourceId: src.id, locator: "a.pdf" }))
    await expect(
      fx.store.unitOfWork(fx.scope, async (tx) => {
        await tx.lease.checkEpoch("blobs", lease1.epoch)
        await tx.versions.create(fx.scope, { documentId: doc.id, versionNo: 1, pdfSha256: ref.sha256, sizeBytes: ref.sizeBytes })
      }),
    ).rejects.toThrow(LeaseLostError)

    const lease2 = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_5:1" })
    await fx.blobs.put(fx.scope, lease2, bytes, { mime: MIME_PDF, maxBytes: 1024 })
    const ver = await fx.store.unitOfWork(fx.scope, async (tx) => {
      await tx.lease.checkEpoch("blobs", lease2.epoch)
      return tx.versions.create(fx.scope, { documentId: doc.id, versionNo: 1, pdfSha256: ref.sha256, sizeBytes: ref.sizeBytes })
    })
    expect(ver.pdfSha256).toBe(ref.sha256)
    expect(await fx.blobs.exists(fx.scope, ref.sha256)).toBe(true)
  } finally {
    fx.cleanup()
  }
}

export async function caseSecondWriterWaitsDuringDelete(): Promise<void> {
  let entered!: () => void
  const enteredP = new Promise<void>((r) => { entered = r })
  let allow!: () => void
  const allowP = new Promise<void>((r) => { allow = r })

  const fx = await createBlobFixture({ seed: 106, hooks: { beforeUnlink: async () => { entered(); await allowP } } })
  try {
    const bytes = new TextEncoder().encode("shared-blob-interleaving")
    const l1 = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_init:1" })
    const ref = await fx.blobs.put(fx.scope, l1, bytes, { mime: MIME_TXT, maxBytes: 1024 })
    await fx.leases.release("blobs", l1.ownerId, l1.epoch)

    const delLease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_del:1" })
    const delP = fx.blobs.deleteUnreferenced(delLease, [ref.sha256]).finally(async () => {
      await fx.leases.release("blobs", delLease.ownerId, delLease.epoch)
    })
    await enteredP

    const events: string[] = []
    const coord = createLeaseCoordinator({
      leases: fx.leases,
      clock: fx.clock,
      ttlMs: 60_000,
      maxWaitMs: 5_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    })
    const w2P = coord.withLease({ name: "blobs", ownerId: "job_w2:1" }, async (w2Lease) => {
      events.push("w2-acquired")
      expect(await fx.blobs.exists(fx.scope, ref.sha256)).toBe(false)
      await fx.blobs.put(fx.scope, w2Lease, bytes, { mime: MIME_TXT, maxBytes: 1024 })
      events.push("w2-reput")
    })

    await new Promise((r) => setTimeout(r, 40))
    expect(events).toEqual([])
    allow()
    expect((await delP).deleted).toBe(1)
    await w2P
    expect(events).toEqual(["w2-acquired", "w2-reput"])
    expect(await fx.blobs.exists(fx.scope, ref.sha256)).toBe(true)
  } finally {
    fx.cleanup()
  }
}

export async function caseNoAcquirePastTtlDuringOpenDeleteTx(): Promise<void> {
  let entered!: () => void
  const enteredP = new Promise<void>((r) => { entered = r })
  let allow!: () => void
  const allowP = new Promise<void>((r) => { allow = r })

  const fx = await createBlobFixture({ seed: 107, hooks: { beforeUnlink: async () => { entered(); await allowP } } })
  try {
    const bytes = new TextEncoder().encode("ttl-expiry-during-delete")
    const l1 = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_init:1", ttlMs: 10_000 })
    const ref = await fx.blobs.put(fx.scope, l1, bytes, { mime: MIME_TXT, maxBytes: 1024 })
    await fx.leases.release("blobs", l1.ownerId, l1.epoch)

    const delLease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_del:1", ttlMs: 10_000 })
    const delP = fx.blobs.deleteUnreferenced(delLease, [ref.sha256])
    await enteredP

    fx.advanceMs(30_000)
    let acquiredWhileOpen = false
    const acqP = fx.leases.acquire("blobs", "job_intruder:1", 10_000).then((h) => {
      acquiredWhileOpen = true
      return h
    })

    await new Promise((r) => setTimeout(r, 50))
    expect(acquiredWhileOpen).toBe(false)
    allow()
    await delP
    const intruder = await acqP
    expect(intruder?.epoch).toBeGreaterThan(delLease.epoch)
  } finally {
    fx.cleanup()
  }
}
