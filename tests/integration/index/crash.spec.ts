import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { VersionNotRetainedError } from "../../../core/application/publish-hooks/index-handoff"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { CanonicalManifest } from "../../../core/domain/canonical/manifest.schema"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/canonical")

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

async function stageDocVersion(params: {
  readonly container: ReturnType<typeof compose>
  readonly scope: WorkspaceScope
  readonly docId: Id<"doc">
  readonly versionNo: number
  readonly title: string
  readonly searchText: string
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly withBlobs?: boolean
  readonly clock: { now(): Date }
}): Promise<Id<"dv">> {
  const lease = await params.container.leases.acquire("blobs", `stage-v${String(params.versionNo)}`, 60_000)
  if (!lease) throw new Error("no blobs lease")
  try {
    const pdfBytes = new TextEncoder().encode(`%PDF-1.4 version ${String(params.versionNo)} ${params.title}`)
    const pdfRef = await params.container.blobs.put(params.scope, lease, pdfBytes, {
      mime: "application/pdf",
      maxBytes: 1024 * 1024,
    })
    let imgSha: string | null = null
    let cropSha: string | null = null
    if (params.withBlobs) {
      const imgRef = await params.container.blobs.put(
        params.scope,
        lease,
        new TextEncoder().encode(`img-v${String(params.versionNo)}`),
        { mime: "image/jpeg", maxBytes: 1024 * 1024 },
      )
      const cropRef = await params.container.blobs.put(
        params.scope,
        lease,
        new TextEncoder().encode(`crop-v${String(params.versionNo)}`),
        { mime: "image/jpeg", maxBytes: 1024 * 1024 },
      )
      imgSha = imgRef.sha256
      cropSha = cropRef.sha256
    }

    const ver = await params.container.catalog.unitOfWork(params.scope, (tx) =>
      tx.versions.create(params.scope, {
        documentId: params.docId,
        versionNo: params.versionNo,
        pdfSha256: pdfRef.sha256,
        sizeBytes: pdfBytes.byteLength,
        pageCount: 1,
        state: "extracting",
      }),
    )

    const basePage = JSON.parse(readFileSync(path.join(FIXTURES_DIR, "table-page.json"), "utf8")) as CanonicalPage
    const page: CanonicalPage = {
      ...basePage,
      workspaceId: params.scope.workspaceId,
      documentId: params.docId,
      documentVersionId: ver.id,
      textSha256: null,
      imageSha256: imgSha,
      items: [
        {
          ...basePage.items[0],
          itemId: params.itemId,
          itemVersionId: params.itemVersionId,
          title: params.title,
          searchText: params.searchText,
          cropSha256: cropSha,
        },
      ],
    }

    const staged = await params.container.publish.stagePage(params.scope, lease, page)
    const manifest: CanonicalManifest = {
      schema: "cs.extraction.doc/1",
      schemaVersion: 1,
      workspaceId: params.scope.workspaceId,
      documentId: params.docId,
      documentVersionId: ver.id,
      versionNo: params.versionNo,
      pdfSha256: pdfRef.sha256,
      pageCount: 1,
      extractorFingerprint: "fp_v1",
      routePolicyVersion: "routes-2026-12-24.1",
      renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
      createdAt: params.clock.now().toISOString(),
      pages: [{ pageNo: 1, status: "ok", pageBlobSha256: staged.blobSha256, artifactId: staged.artifactId, itemCount: 1 }],
    }
    await params.container.publish.finalizeStaging(params.scope, lease, manifest)
    return ver.id
  } finally {
    await params.container.leases.release("blobs", `stage-v${String(params.versionNo)}`, lease.epoch)
  }
}

describe("publish crash consistency and rollback retention", () => {
  it("AC-33: with crashes after the index write, after the pointer flip and after old-doc deletion, search returns exactly one consistent version and index.reconcile converges", async () => {
    for (const crashPoint of ["after_index_write", "after_pointer_flip", "after_old_doc_delete"] as const) {
      const tmp = mkdtempSync(path.join(os.tmpdir(), `exhibit-crash-${crashPoint}-`))
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(71))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const principal = {
        kind: "user" as const,
        userId: prep.localUserId,
        workspaceId: prep.defaultWorkspaceId,
        role: "owner" as const,
        via: "local" as const,
      }
      const scope: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "user", userId: prep.localUserId },
        requestId: `req-${crashPoint}`,
      }

      let armed = false
      const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
        clock,
        idGen,
        role: "worker",
        onPublishCrash: (pt) => {
          if (armed && pt === crashPoint) {
            throw new Error(`injected crash at ${pt}`)
          }
        },
      })

      try {
        const docId = await container.catalog.unitOfWork(scope, async (tx) => {
          const src = await tx.sources.create(scope, { kind: "upload", name: "Uploads", configJson: "{}" })
          const doc = await tx.documents.upsertByLocator(scope, { sourceId: src.id, locator: "c.pdf", title: "Crash" })
          return doc.id
        })
        const itmId = idGen.next("itm")
        const itv1 = idGen.next("itv")
        const itv2 = idGen.next("itv")

        const dv1 = await stageDocVersion({
          container,
          scope,
          docId,
          versionNo: 1,
          title: "Version One Metrics",
          searchText: "consistent anchor metric version one",
          itemId: itmId,
          itemVersionId: itv1,
          clock,
        })
        const p1 = await container.publish.publishVersion(scope, { documentVersionId: dv1, ownerId: "w1" })
        expect(p1.status).toBe("published")

        const dv2 = await stageDocVersion({
          container,
          scope,
          docId,
          versionNo: 2,
          title: "Version Two Metrics",
          searchText: "consistent anchor metric version two",
          itemId: itmId,
          itemVersionId: itv2,
          clock,
        })

        armed = true
        await expect(
          container.publish.publishVersion(scope, { documentVersionId: dv2, ownerId: "w2" }),
        ).rejects.toThrow(`injected crash at ${crashPoint}`)

        const searchSvc = container.services.search
        const indexSvc = container.services.index
        if (!searchSvc || !indexSvc) throw new Error("search/index services missing")
        // Search must return EXACTLY one consistent version (never 0 and never 2!)
        const searchRes = await searchSvc.search(
          principal,
          { q: "consistent anchor metric", mode: "keyword", limit: 10 },
          { requestId: "req-check" },
        )
        expect(searchRes.data).toHaveLength(1)
        const expectedItv = crashPoint === "after_index_write" ? itv1 : itv2
        expect(searchRes.data[0].itemVersionId).toBe(expectedItv)

        // index.reconcile converges index to catalog
        await indexSvc.reconcile(scope)
        const afterReconcile = await searchSvc.search(
          principal,
          { q: "consistent anchor metric", mode: "keyword", limit: 10 },
          { requestId: "req-after-rec" },
        )
        expect(afterReconcile.data.map((d) => d.itemVersionId)).toEqual([expectedItv])
      } finally {
        await container.close()
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  })

  it("AC-33: rollback re-points to a superseded version, re-syncs its index docs and audits who and why; corpus_stats equals count(*) after publish, delete and rollback", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-rollback-ret-"))
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createIdGen(clock, seededEntropy(72))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const principal = {
      kind: "user" as const,
      userId: prep.localUserId,
      workspaceId: prep.defaultWorkspaceId,
      role: "owner" as const,
      via: "local" as const,
    }
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-rb-1",
    }
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const sqlite = container.catalog as SqliteCatalogStore

    try {
      const docId = await container.catalog.unitOfWork(scope, async (tx) => {
        const src = await tx.sources.create(scope, { kind: "upload", name: "Uploads", configJson: "{}" })
        const doc = await tx.documents.upsertByLocator(scope, { sourceId: src.id, locator: "rb.pdf", title: "RB" })
        return doc.id
      })
      const itmId = idGen.next("itm")
      const versionIds: Id<"dv">[] = []
      const itvIds: Id<"itv">[] = []

      // Publish 5 versions so v1 is beyond the last 3 superseded versions (v2, v3, v4 kept; v5 published)
      for (let v = 1; v <= 5; v += 1) {
        nowMs += 60_000
        const itv = idGen.next("itv")
        const dv = await stageDocVersion({
          container,
          scope,
          docId,
          versionNo: v,
          title: `Rollback Version ${String(v)}`,
          searchText: `rollback marker version_${String(v)}`,
          itemId: itmId,
          itemVersionId: itv,
          withBlobs: true,
          clock,
        })
        const pub = await container.publish.publishVersion(scope, { documentVersionId: dv, ownerId: `w-${String(v)}` })
        expect(pub.status).toBe("published")
        versionIds.push(dv)
        itvIds.push(itv)
      }

      // Run retention sweep: keeps last 3 superseded (v2, v3, v4), nulls v1's blobs
      await container.services.retention.sweep()

      // Rollback to v1 (blobs nulled by retention beyond last 3 superseded) -> refused with version_not_retained naming re-ingest
      let caught: unknown
      try {
        await container.publish.rollbackVersion(scope, {
          targetVersionId: versionIds[0],
          ownerId: "w-rb-old",
          reason: "Try old version",
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(VersionNotRetainedError)
      expect((caught as VersionNotRetainedError).code).toBe("version_not_retained")
      expect((caught as Error).message.toLowerCase()).toContain("re-ingest")

      // Rollback to v4 (retained!) -> succeeds, re-syncs index docs, audits who and why
      const rb = await container.publish.rollbackVersion(scope, {
        targetVersionId: versionIds[3],
        ownerId: "w-rb-4",
        reason: "Revert v5 regression",
      })
      expect(rb.status).toBe("published")

      const searchSvc = container.services.search
      const indexSvc = container.services.index
      if (!searchSvc || !indexSvc) throw new Error("search/index services missing")

      const foundV4 = await searchSvc.search(
        principal,
        { q: "version_4", mode: "keyword", limit: 5 },
        { requestId: "req-find-v4" },
      )
      expect(foundV4.data.map((h) => h.itemVersionId)).toEqual([itvIds[3]])
      const goneV5 = await searchSvc.search(
        principal,
        { q: "version_5", mode: "keyword", limit: 5 },
        { requestId: "req-gone-v5" },
      )
      expect(goneV5.data).toHaveLength(0)

      // Check audit who & why and corpus_stats == count(*)
      const checkDb = sqlite.writer.readOnly((db) => ({
        audit: db
          .prepare("select actor_id, details_json from audit_event where workspace_id = ? and action = 'document_version.rollback'")
          .all(prep.defaultWorkspaceId) as { actor_id: string; details_json: string }[],
        stats: db.prepare("select documents, charts, tables from corpus_stats where workspace_id = ?").get(
          prep.defaultWorkspaceId,
        ) as { documents: number; charts: number; tables: number },
        actualDocs: (db.prepare("select count(*) as n from document where workspace_id = ? and published_version_id is not null and deleted_at is null").get(prep.defaultWorkspaceId) as { n: number }).n,
        actualTables: (db.prepare("select count(*) as n from item_version where workspace_id = ? and status = 'live' and kind = 'table'").get(prep.defaultWorkspaceId) as { n: number }).n,
      }))
      expect(checkDb.audit).toHaveLength(1)
      expect(checkDb.audit[0].actor_id).toBe(prep.localUserId)
      expect(checkDb.audit[0].details_json).toContain("Revert v5 regression")
      expect(checkDb.stats.documents).toBe(checkDb.actualDocs)
      expect(checkDb.stats.tables).toBe(checkDb.actualTables)

      // Soft-delete updates corpus_stats to match count(*)
      await container.catalog.unitOfWork(scope, (tx) => tx.documents.softDelete(scope, docId, "cleanup"))
      await indexSvc.reconcile(scope)
      const afterDel = sqlite.writer.readOnly((db) => ({
        stats: db.prepare("select documents, charts, tables from corpus_stats where workspace_id = ?").get(
          prep.defaultWorkspaceId,
        ) as { documents: number; charts: number; tables: number },
        actualDocs: (db.prepare("select count(*) as n from document where workspace_id = ? and published_version_id is not null and deleted_at is null").get(prep.defaultWorkspaceId) as { n: number }).n,
      }))
      expect(afterDel.stats.documents).toBe(afterDel.actualDocs)
      expect(afterDel.stats.tables).toBe(0)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
