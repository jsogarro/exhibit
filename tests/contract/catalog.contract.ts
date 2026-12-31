import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { CatalogStore, CatalogTx, WorkspaceScope } from "../../core/application/ports/catalog"
import { createIdGen, type EntropySource, type Id } from "../../core/domain/ids"
import { createSqliteCatalogStore } from "../../core/adapters/catalog-sqlite/store"
import { prepareDataRoot } from "../../core/adapters/catalog-sqlite/prepare"

export interface CatalogContractFixture {
  readonly store: CatalogStore
  readonly wsA: WorkspaceScope
  readonly wsB: WorkspaceScope
  readonly userId: Id<"usr">
  readonly idGen: ReturnType<typeof createIdGen>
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

async function seedDocumentAndItem(tx: CatalogTx, scope: WorkspaceScope) {
  const source = await tx.sources.create(scope, {
    kind: "upload",
    name: "Quarterly Reports",
    configJson: "{}",
  })
  const doc = await tx.documents.upsertByLocator(scope, {
    sourceId: source.id,
    locator: "2026/q1.pdf",
    title: "Identical Title",
  })
  const blobSha = "a".repeat(64)
  await tx.blobs.putMeta(scope, {
    sha256: blobSha,
    sizeBytes: 1024,
    mime: "application/pdf",
    storageKey: `blobs/w/${scope.workspaceId}/aa/${blobSha}`,
  })
  const version = await tx.versions.create(scope, {
    documentId: doc.id,
    versionNo: 1,
    pdfSha256: blobSha,
    sizeBytes: 1024,
  })
  await tx.pages.upsert(scope, { documentVersionId: version.id, pageNo: 1, status: "ok" })
  const item = await tx.items.create(scope, { documentId: doc.id, kind: "chart" })
  const itemVersion = await tx.items.createVersion(scope, {
    itemId: item.id,
    documentVersionId: version.id,
    pageNo: 1,
    ordinal: 1,
    kind: "chart",
    title: "Identical Chart",
    titlePrinted: true,
    summary: "Identical summary text",
    searchText: "identical searchable text",
    extractionMethod: "vlm",
    status: "live",
  })
  return { source, doc, version, item, itemVersion }
}

async function seedIdenticalWorkspace(fx: CatalogContractFixture, scope: WorkspaceScope) {
  return fx.store.unitOfWork(scope, async (tx) => {
    const core = await seedDocumentAndItem(tx, scope)
    const collection = await tx.collections.create(scope, {
      name: "Identical Collection",
      ownerId: fx.userId,
    })
    const comment = await tx.comments.create(scope, {
      targetType: "item",
      targetId: core.item.id,
      authorId: fx.userId,
      body: "Identical comment",
    })
    const savedSearch = await tx.savedSearches.create(scope, {
      ownerId: fx.userId,
      name: "Identical Saved Search",
      queryJson: '{"q":"identical"}',
    })
    const jobRes = await tx.jobs.enqueue({
      type: "ingest.preflight",
      idempotencyKey: "same-key",
      payloadJson: '{"x":1}',
    })
    return { ...core, collection, comment, savedSearch, job: jobRes.job }
  })
}

type SeededWorkspace = Awaited<ReturnType<typeof seedIdenticalWorkspace>>

async function assertReadIsolation(
  fx: CatalogContractFixture,
  a: SeededWorkspace,
  b: SeededWorkspace,
): Promise<void> {
  expect(await fx.store.read.documents.get(fx.wsA, b.doc.id)).toBeNull()
  expect(await fx.store.read.documents.get(fx.wsB, a.doc.id)).toBeNull()
  expect((await fx.store.read.documents.list(fx.wsA)).rows.map((r) => r.id)).toEqual([a.doc.id])
  expect((await fx.store.read.documents.list(fx.wsB)).rows.map((r) => r.id)).toEqual([b.doc.id])

  const hydratedA = await fx.store.read.items.hydrateLive(fx.wsA, [a.itemVersion.id, b.itemVersion.id])
  expect(hydratedA.items.map((i) => i.id)).toEqual([a.itemVersion.id])
  expect(hydratedA.dropped).toBe(1)
  expect((await fx.store.read.items.listLive(fx.wsA)).rows.map((r) => r.id)).toEqual([a.itemVersion.id])

  expect(await fx.store.read.sources.get(fx.wsA, b.source.id)).toBeNull()
  expect(await fx.store.read.collections.get(fx.wsA, b.collection.id)).toBeNull()
  expect(await fx.store.read.comments.listByTarget(fx.wsA, "item", b.item.id)).toEqual([])
  expect(await fx.store.read.savedSearches.get(fx.wsA, b.savedSearch.id)).toBeNull()
  expect(await fx.store.read.jobs.get(fx.wsA, b.job.id)).toBeNull()
}

async function assertWriteIsolation(fx: CatalogContractFixture, b: SeededWorkspace): Promise<void> {
  await fx.store.unitOfWork(fx.wsA, async (tx) => {
    await tx.documents.setMetadata(fx.wsA, b.doc.id, { title: "Mutated from A" })
    await tx.documents.softDelete(fx.wsA, b.doc.id, "cross-ws-delete")
    await tx.collections.delete(fx.wsA, b.collection.id)
    await tx.comments.softDelete(fx.wsA, b.comment.id)
    await tx.savedSearches.softDelete(fx.wsA, b.savedSearch.id)
  })

  const docBAfter = await fx.store.read.documents.get(fx.wsB, b.doc.id)
  expect(docBAfter?.title).toBe("Identical Title")
  expect(docBAfter?.deletedAt).toBeNull()
  expect(await fx.store.read.collections.get(fx.wsB, b.collection.id)).not.toBeNull()
  expect((await fx.store.read.comments.listByTarget(fx.wsB, "item", b.item.id)).length).toBe(1)
  expect(await fx.store.read.savedSearches.get(fx.wsB, b.savedSearch.id)).not.toBeNull()
}

export function runCatalogContract(
  suiteName: string,
  createFixture: () => Promise<CatalogContractFixture>,
): void {
  describe(`CatalogStore contract (${suiteName})`, () => {
    it("AC-10: a child whose parent exists only in another workspace is rejected", async () => {
      const fx = await createFixture()
      try {
        const srcA = await fx.store.unitOfWork(fx.wsA, async (tx) =>
          tx.sources.create(fx.wsA, { kind: "upload", name: "shared-name", configJson: "{}" }),
        )

        await expect(
          fx.store.unitOfWork(fx.wsB, async (tx) =>
            tx.documents.upsertByLocator(fx.wsB, {
              sourceId: srcA.id,
              locator: "report.pdf",
              title: "Cross-workspace attempt",
            }),
          ),
        ).rejects.toThrow(/FOREIGN KEY/i)
      } finally {
        await fx.cleanup()
      }
    })

    it("AC-10: two workspaces with identical keys and text never read, update or delete across", async () => {
      const fx = await createFixture()
      try {
        const a = await seedIdenticalWorkspace(fx, fx.wsA)
        const b = await seedIdenticalWorkspace(fx, fx.wsB)
        await assertReadIsolation(fx, a, b)
        await assertWriteIsolation(fx, b)
      } finally {
        await fx.cleanup()
      }
    })
  })
}

runCatalogContract("catalog-sqlite", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-cat-contract-"))
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  const idGen = createIdGen(clock, seededEntropy(101))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen })

  const wsBId = await store.createWorkspace({
    slug: "workspace-b",
    name: "Workspace B",
    ownerId: prep.localUserId,
  })

  const wsA: WorkspaceScope = {
    workspaceId: prep.defaultWorkspaceId,
    actor: { kind: "user", userId: prep.localUserId },
    requestId: "req-a",
  }
  const wsB: WorkspaceScope = {
    workspaceId: wsBId,
    actor: { kind: "user", userId: prep.localUserId },
    requestId: "req-b",
  }

  return {
    store,
    wsA,
    wsB,
    userId: prep.localUserId,
    idGen,
    cleanup: () => {
      store.close()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
})
