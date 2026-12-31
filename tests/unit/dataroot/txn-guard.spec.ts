import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { BlobStore } from "../../../core/application/ports/blob"
import { loadConfig } from "../../../core/config/load"
import { compose } from "../../../core/compose"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { NestedUnitOfWorkError } from "../../../core/adapters/catalog-sqlite/writer"
import { runInsideTxnMarker, TxnGuardError, txnGuard } from "../../../core/adapters/txn-guard"

describe("transaction guard", () => {
  it("AC-16: [r7#1a] adapters throw inside an open catalog transaction except deleteUnreferenced", async () => {
    const fakeBlob: BlobStore = {
      put: () =>
        Promise.resolve({
          workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          sha256: "a".repeat(64),
          sizeBytes: 1,
          mime: "application/pdf",
        }),
      get: () => Promise.resolve(new ReadableStream<Uint8Array>()),
      exists: () => Promise.resolve(true),
      deleteUnreferenced: () => Promise.resolve({ deleted: 1, kept: 0 }),
    }

    const fakeIndex = {
      upsert: () => Promise.resolve({ written: 1 }),
      queryText: () => Promise.resolve({ candidates: [], nextCursor: null }),
    }

    const fakeGateway = {
      call: () => Promise.resolve({ value: "ok" }),
    }

    const guardedBlob = txnGuard(fakeBlob, { name: "BlobStore", exempt: ["deleteUnreferenced"] })
    const guardedIndex = txnGuard(fakeIndex, { name: "SearchIndex" })
    const guardedGateway = txnGuard(fakeGateway, { name: "Gateway" })

    const dummyScope = {
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      actor: { kind: "system" as const, component: "test" },
      requestId: "req-1",
    }
    const dummyLease = {
      name: "blobs",
      ownerId: "job_1:1",
      epoch: 1,
      expiresAt: "2026-12-24T00:00:00.000Z",
    }

    await expect(
      guardedBlob.put(dummyScope, dummyLease, new Uint8Array([1]), { mime: "application/pdf", maxBytes: 10 }),
    ).resolves.toBeDefined()
    await expect(guardedIndex.upsert()).resolves.toEqual({ written: 1 })
    await expect(guardedGateway.call()).resolves.toEqual({ value: "ok" })

    await runInsideTxnMarker(async () => {
      await expect(
        guardedBlob.put(dummyScope, dummyLease, new Uint8Array([1]), { mime: "application/pdf", maxBytes: 10 }),
      ).rejects.toThrow(TxnGuardError)
      await expect(guardedIndex.upsert()).rejects.toThrow(TxnGuardError)
      await expect(guardedGateway.call()).rejects.toThrow(TxnGuardError)
      await expect(guardedBlob.deleteUnreferenced(dummyLease, ["a".repeat(64)])).resolves.toEqual({
        deleted: 1,
        kept: 0,
      })
    })
  })

  it("AC-16: [r7#1b] the real BlobStore.put throws inside an open catalog transaction and deleteUnreferenced does not", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-txnguard-real-"))
    try {
      const prep = await prepareDataRoot(tmp)
      const { config } = loadConfig({ CS_DATA_ROOT: tmp })
      const container = compose(config, { role: "worker" })
      try {
        const scope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "system" as const, component: "test" },
          requestId: "req-r7-1b",
        }
        const lease = await container.leases.acquire("blobs", "job_r7_1b:1", 60_000)
        if (!lease) throw new Error("expected blobs lease")
        const bytes = new TextEncoder().encode("real-blob-for-txn-guard")
        const ref = await container.blobs.put(scope, lease, bytes, {
          mime: "application/octet-stream",
          maxBytes: 1024,
        })

        // Inside an open catalog unitOfWork:
        // - put throws TxnGuardError (code: txn_guard)
        // - deleteUnreferenced is exempt from txnGuard; because it opens its own transaction,
        //   calling it inside an open unit fails nested_unit_of_work, NEVER txn_guard (B4-11)
        await container.catalog.unitOfWork(scope, async () => {
          await expect(
            container.blobs.put(scope, lease, bytes, { mime: "application/octet-stream", maxBytes: 1024 }),
          ).rejects.toThrow(TxnGuardError)

          try {
            await container.blobs.deleteUnreferenced(lease, [ref.sha256])
            expect.fail("expected nested_unit_of_work")
          } catch (err) {
            expect(err).not.toBeInstanceOf(TxnGuardError)
            expect(err).toBeInstanceOf(NestedUnitOfWorkError)
          }
        })

        // Outside any unitOfWork, deleteUnreferenced deletes the unreferenced blob cleanly
        const del = await container.blobs.deleteUnreferenced(lease, [ref.sha256])
        expect(del).toEqual({ deleted: 1, kept: 0 })
      } finally {
        await container.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: [r7#1d] a gateway call inside an open catalog transaction throws", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-txnguard-gw-"))
    try {
      const prep = await prepareDataRoot(tmp)
      const { config } = loadConfig({ CS_DATA_ROOT: tmp })
      const container = compose(config, { role: "worker" })
      try {
        const scope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "system" as const, component: "test" },
          requestId: "req-r7-1d",
        }
        const req = {
          workspaceId: prep.defaultWorkspaceId,
          task: "extract.page.detect" as const,
          inputs: { imageCount: 1 },
          constraints: { privacy: "no_train" as const, maxCostUsd: 0.05 },
          jobId: null,
        }
        // Pure route() works cleanly inside or outside a transaction
        const decision = container.gateway.route(req)
        expect(decision.task).toBe("extract.page.detect")

        // Calling gateway.call() inside an open catalog unitOfWork throws TxnGuardError
        await container.catalog.unitOfWork(scope, async () => {
          await expect(
            container.gateway.call(
              req,
              { kind: "chat", messages: [{ role: "user", content: "hi" }] },
              (raw) => raw,
              {
                signal: new AbortController().signal,
                reservation: {
                  id: "rsv_01ARZ3NDEKTSV4RRFFQ69G5FAV",
                  workspaceId: prep.defaultWorkspaceId,
                  jobId: null,
                  userId: null,
                  apiKeyId: null,
                  task: "extract.page.detect",
                  micros: 10_000,
                  createdAt: "2026-12-24T00:00:00.000Z",
                  expiresAt: "2026-12-24T00:01:00.000Z",
                },
                source: "job",
                requestId: "req-r7-1d",
              },
            ),
          ).rejects.toThrow(TxnGuardError)
        })
      } finally {
        await container.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: [r7#1e] an index call inside an open catalog transaction throws", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-txnguard-idx-"))
    try {
      const prep = await prepareDataRoot(tmp)
      const { config } = loadConfig({ CS_DATA_ROOT: tmp })
      const container = compose(config, { role: "worker" })
      try {
        const scope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "system" as const, component: "test" },
          requestId: "req-r7-1e",
        }
        // Outside a catalog transaction, searchIndex.listDocIds succeeds
        await expect(container.searchIndex.listDocIds(undefined, 5)).resolves.toBeDefined()

        // Inside an open catalog unitOfWork, any index call throws TxnGuardError
        await container.catalog.unitOfWork(scope, async () => {
          await expect(container.searchIndex.listDocIds(undefined, 5)).rejects.toThrow(TxnGuardError)
          await expect(
            container.searchIndex.queryText({
              text: "revenue",
              filter: { workspaceId: prep.defaultWorkspaceId },
              limit: 5,
            }),
          ).rejects.toThrow(TxnGuardError)
        })
      } finally {
        await container.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
