import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { CanonicalManifest } from "../../../core/domain/canonical/manifest.schema"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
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

function loadPageFixture(name: string): CanonicalPage {
  return JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as CanonicalPage
}

async function setupEnv(seed: number) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-publish-rev-"))
  let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
  const clock = {
    now: () => new Date(nowMs),
    advance: (ms: number) => {
      nowMs += ms
    },
  }
  const idGen = createIdGen(clock, seededEntropy(seed))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const config = loadConfig({ CS_DATA_ROOT: tmp }).config
  const container = compose(config, { clock, idGen, role: "worker" })
  const scope: WorkspaceScope = {
    workspaceId: prep.defaultWorkspaceId,
    actor: { kind: "user", userId: prep.localUserId },
    requestId: "req_w08_rev",
  }
  const sqlite = container.catalog as SqliteCatalogStore
  return { tmp, clock, idGen, container, scope, sqlite }
}

async function putFakePdf(
  env: Awaited<ReturnType<typeof setupEnv>>,
  bytes: Uint8Array,
): Promise<string> {
  const lease = await env.container.leases.acquire("blobs", "test-owner", 60_000)
  if (!lease) throw new Error("failed to acquire blobs lease")
  try {
    const ref = await env.container.blobs.put(env.scope, lease, bytes, {
      mime: "application/pdf",
      maxBytes: 1024 * 1024,
    })
    return ref.sha256
  } finally {
    await env.container.leases.release("blobs", "test-owner", lease.epoch)
  }
}

describe("staged version publication and revision protection", () => {
  it("AC-32: a revision whose pages all fail leaves the previous version published and counted, and the new version is failed", async () => {
    const env = await setupEnv(101)
    try {
      const pdf1 = await putFakePdf(env, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]))
      const pdf2 = await putFakePdf(env, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32]))

      const { docId, dv1Id, dv2Id } = await env.container.catalog.unitOfWork(env.scope, async (tx) => {
        const src = await tx.sources.create(env.scope, {
          kind: "upload",
          name: "Uploads",
          configJson: "{}",
        })
        const doc = await tx.documents.upsertByLocator(env.scope, {
          sourceId: src.id,
          locator: "report.pdf",
          title: "Annual Report",
        })
        const v1 = await tx.versions.create(env.scope, {
          documentId: doc.id,
          versionNo: 1,
          pdfSha256: pdf1,
          sizeBytes: 6,
          pageCount: 2,
          state: "extracting",
        })
        const v2 = await tx.versions.create(env.scope, {
          documentId: doc.id,
          versionNo: 2,
          pdfSha256: pdf2,
          sizeBytes: 6,
          pageCount: 2,
          state: "extracting",
        })
        return { docId: doc.id, dv1Id: v1.id, dv2Id: v2.id }
      })

      // Stage v1 with table + chart pages (2 items: 1 table, 1 chart) and publish it
      const p1 = {
        ...loadPageFixture("table-page.json"),
        workspaceId: env.scope.workspaceId,
        documentId: docId,
        documentVersionId: dv1Id,
      }
      const p2 = {
        ...loadPageFixture("chart-page.json"),
        workspaceId: env.scope.workspaceId,
        documentId: docId,
        documentVersionId: dv1Id,
      }
      const blobsLease1 = await env.container.leases.acquire("blobs", "stage-v1", 60_000)
      if (!blobsLease1) throw new Error("no blobs lease")
      let p1BlobSha: string
      let p2BlobSha: string
      try {
        // Put dummy blobs referenced by p1/p2 (or strip optional image/text/crop sha256)
        p1.textSha256 = null
        p1.imageSha256 = null
        p1.items[0].cropSha256 = null
        p2.textSha256 = null
        p2.imageSha256 = null
        p2.items[0].cropSha256 = null
        const s1 = await env.container.publish.stagePage(env.scope, blobsLease1, p1)
        const s2 = await env.container.publish.stagePage(env.scope, blobsLease1, p2)
        p1BlobSha = s1.blobSha256
        p2BlobSha = s2.blobSha256
        const manifest1: CanonicalManifest = {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: env.scope.workspaceId,
          documentId: docId,
          documentVersionId: dv1Id,
          versionNo: 1,
          pdfSha256: pdf1,
          pageCount: 2,
          extractorFingerprint: "fp_v1",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: env.clock.now().toISOString(),
          pages: [
            { pageNo: 1, status: "ok", pageBlobSha256: p1BlobSha, artifactId: s1.artifactId, itemCount: 1 },
            { pageNo: 2, status: "ok", pageBlobSha256: p2BlobSha, artifactId: s2.artifactId, itemCount: 1 },
          ],
        }
        await env.container.publish.finalizeStaging(env.scope, blobsLease1, manifest1)
      } finally {
        await env.container.leases.release("blobs", "stage-v1", blobsLease1.epoch)
      }

      const pub1 = await env.container.publish.publishVersion(env.scope, {
        documentVersionId: dv1Id,
        ownerId: "worker-1",
      })
      expect(pub1.status).toBe("published")

      const blobsLease2 = await env.container.leases.acquire("blobs", "stage-v2", 60_000)
      if (!blobsLease2) throw new Error("no blobs lease")
      try {
        const failManifest: CanonicalManifest = {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: env.scope.workspaceId,
          documentId: docId,
          documentVersionId: dv2Id,
          versionNo: 2,
          pdfSha256: pdf2,
          pageCount: 2,
          extractorFingerprint: "fp_v1",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: env.clock.now().toISOString(),
          pages: [
            { pageNo: 1, status: "failed", pageBlobSha256: null, itemCount: 0 },
            { pageNo: 2, status: "failed", pageBlobSha256: null, itemCount: 0 },
          ],
        }
        const staged2 = await env.container.publish.finalizeStaging(
          env.scope,
          blobsLease2,
          failManifest,
        )
        expect(staged2.state).toBe("failed")
      } finally {
        await env.container.leases.release("blobs", "stage-v2", blobsLease2.epoch)
      }

      // Assert previous version remains published & counted, and v2 is failed
      const state = env.sqlite.writer.readOnly((db) => {
        const doc = db
          .prepare("select published_version_id from document where workspace_id = ? and id = ?")
          .get(env.scope.workspaceId, docId) as { published_version_id: Id<"dv"> | null }
        const v1 = db
          .prepare("select state from document_version where workspace_id = ? and id = ?")
          .get(env.scope.workspaceId, dv1Id) as { state: string }
        const v2 = db
          .prepare("select state from document_version where workspace_id = ? and id = ?")
          .get(env.scope.workspaceId, dv2Id) as { state: string }
        const stats = db
          .prepare("select documents, charts, tables from corpus_stats where workspace_id = ?")
          .get(env.scope.workspaceId) as { documents: number; charts: number; tables: number }
        return { doc, v1, v2, stats }
      })

      expect(state.doc.published_version_id).toBe(dv1Id)
      expect(state.v1.state).toBe("published")
      expect(state.v2.state).toBe("failed")
      expect(state.stats).toEqual({ documents: 1, charts: 1, tables: 1 })
    } finally {
      await env.container.close()
      rmSync(env.tmp, { recursive: true, force: true })
    }
  })

  it("AC-32: a revision whose pages all return zero items is blocked by the item ratio", async () => {
    const env = await setupEnv(102)
    try {
      const pdf1 = await putFakePdf(env, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x33]))
      const pdf2 = await putFakePdf(env, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x34]))

      const { docId, dv1Id, dv2Id } = await env.container.catalog.unitOfWork(env.scope, async (tx) => {
        const src = await tx.sources.create(env.scope, {
          kind: "upload",
          name: "Uploads",
          configJson: "{}",
        })
        const doc = await tx.documents.upsertByLocator(env.scope, {
          sourceId: src.id,
          locator: "quarterly.pdf",
          title: "Quarterly Filing",
        })
        const v1 = await tx.versions.create(env.scope, {
          documentId: doc.id,
          versionNo: 1,
          pdfSha256: pdf1,
          sizeBytes: 6,
          pageCount: 1,
          state: "extracting",
        })
        const v2 = await tx.versions.create(env.scope, {
          documentId: doc.id,
          versionNo: 2,
          pdfSha256: pdf2,
          sizeBytes: 6,
          pageCount: 1,
          state: "extracting",
        })
        return { docId: doc.id, dv1Id: v1.id, dv2Id: v2.id }
      })

      // Publish v1 with 1 item
      const p1 = {
        ...loadPageFixture("table-page.json"),
        workspaceId: env.scope.workspaceId,
        documentId: docId,
        documentVersionId: dv1Id,
        textSha256: null,
        imageSha256: null,
      }
      p1.items[0].cropSha256 = null

      const blobsLease = await env.container.leases.acquire("blobs", "stage-zero", 60_000)
      if (!blobsLease) throw new Error("no blobs lease")
      try {
        const s1 = await env.container.publish.stagePage(env.scope, blobsLease, p1)
        await env.container.publish.finalizeStaging(env.scope, blobsLease, {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: env.scope.workspaceId,
          documentId: docId,
          documentVersionId: dv1Id,
          versionNo: 1,
          pdfSha256: pdf1,
          pageCount: 1,
          extractorFingerprint: "fp_v1",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: env.clock.now().toISOString(),
          pages: [
            { pageNo: 1, status: "ok", pageBlobSha256: s1.blobSha256, artifactId: s1.artifactId, itemCount: 1 },
          ],
        })

        // Stage v2 with page status ok, 0 items
        const emptyPage: CanonicalPage = {
          ...p1,
          documentVersionId: dv2Id,
          items: [],
        }
        const s2 = await env.container.publish.stagePage(env.scope, blobsLease, emptyPage)
        await env.container.publish.finalizeStaging(env.scope, blobsLease, {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: env.scope.workspaceId,
          documentId: docId,
          documentVersionId: dv2Id,
          versionNo: 2,
          pdfSha256: pdf2,
          pageCount: 1,
          extractorFingerprint: "fp_v1",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: env.clock.now().toISOString(),
          pages: [
            { pageNo: 1, status: "ok", pageBlobSha256: s2.blobSha256, artifactId: s2.artifactId, itemCount: 0 },
          ],
        })
      } finally {
        await env.container.leases.release("blobs", "stage-zero", blobsLease.epoch)
      }

      const pub1 = await env.container.publish.publishVersion(env.scope, {
        documentVersionId: dv1Id,
        ownerId: "worker-1",
      })
      expect(pub1.status).toBe("published")

      // Attempt to publish v2 -> blocked by low_item_ratio, v1 stays published
      const pub2 = await env.container.publish.publishVersion(env.scope, {
        documentVersionId: dv2Id,
        ownerId: "worker-1",
      })
      expect(pub2.status).toBe("blocked")
      if (pub2.status === "blocked") {
        expect(pub2.blockers.some((b) => b.code === "low_item_ratio")).toBe(true)
      }

      const afterBlocked = env.sqlite.writer.readOnly((db) => {
        const doc = db
          .prepare("select published_version_id from document where workspace_id = ? and id = ?")
          .get(env.scope.workspaceId, docId) as { published_version_id: Id<"dv"> | null }
        const v2 = db
          .prepare("select state, publish_blockers_json from document_version where workspace_id = ? and id = ?")
          .get(env.scope.workspaceId, dv2Id) as { state: string; publish_blockers_json: string | null }
        return { doc, v2 }
      })
      expect(afterBlocked.doc.published_version_id).toBe(dv1Id)
      expect(afterBlocked.v2.state).toBe("staged")
      expect(afterBlocked.v2.publish_blockers_json).toContain("low_item_ratio")

      // Force-publishing v2 with a reason succeeds and writes an audit event
      const forced = await env.container.publish.publishVersion(env.scope, {
        documentVersionId: dv2Id,
        ownerId: "worker-1",
        force: { reason: "Document revised to narrative-only filing" },
      })
      expect(forced.status).toBe("published")
      const auditRows = env.sqlite.writer.readOnly((db) =>
        db
          .prepare(
            "select action, details_json from audit_event where workspace_id = ? and target_id = ? order by seq asc",
          )
          .all(env.scope.workspaceId, dv2Id) as { action: string; details_json: string }[],
      )
      expect(auditRows.some((r) => r.action === "document_version.publish" && r.details_json.includes("forced"))).toBe(
        true,
      )

      // Rollback to superseded v1 restores pointer, updates corpus_stats, and audits who and why
      expect(await env.container.publish.getDisplayState(env.scope, dv2Id)).toBe("ready")
      await expect(
        env.container.publish.rollbackVersion(env.scope, {
          targetVersionId: dv1Id,
          ownerId: "worker-1",
          reason: "  ",
        }),
      ).rejects.toThrow("Force publish requires a non-empty reason")

      const rolledBack = await env.container.publish.rollbackVersion(env.scope, {
        targetVersionId: dv1Id,
        ownerId: "worker-1",
        reason: "Restore table version",
      })
      expect(rolledBack.status).toBe("published")
      expect(rolledBack.documentVersionId).toBe(dv1Id)
      const afterRollback = env.sqlite.writer.readOnly((db) => ({
        ptr: (db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(env.scope.workspaceId, docId) as { published_version_id: Id<"dv"> }).published_version_id,
        stats: db.prepare("select documents, charts, tables from corpus_stats where workspace_id = ?").get(env.scope.workspaceId) as { documents: number; charts: number; tables: number },
        audit: db.prepare("select action, details_json from audit_event where workspace_id = ? and action = 'document_version.rollback'").all(env.scope.workspaceId) as { action: string; details_json: string }[],
      }))
      expect(afterRollback.ptr).toBe(dv1Id)
      expect(afterRollback.stats).toEqual({ documents: 1, charts: 0, tables: 1 })
      expect(afterRollback.audit).toHaveLength(1)
      expect(afterRollback.audit[0].details_json).toContain("Restore table version")
    } finally {
      await env.container.close()
      rmSync(env.tmp, { recursive: true, force: true })
    }
  })
})
