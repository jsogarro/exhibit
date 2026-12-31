import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it, vi } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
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

describe("failed revision preserves previous searchable version", () => {
  it("AC-32@M4: a failed revision leaves the previous version searchable and issues no index delete", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-rev-m4-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(88))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const fakeIdx = createFakeSearchIndex({
      corpusId: prep.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
    })
    await fakeIdx.ensure()
    const deleteSpy = vi.spyOn(fakeIdx, "deleteDocs")

    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      searchIndex: fakeIdx,
    })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-rev-m4",
    }
    const principal = {
      kind: "user" as const,
      userId: prep.localUserId,
      workspaceId: prep.defaultWorkspaceId,
      role: "owner" as const,
      via: "local" as const,
    }

    try {
      const lease = await container.leases.acquire("blobs", "rev-setup", 60_000)
      if (!lease) throw new Error("no blobs lease")
      let dv1!: Id<"dv">
      let dv2!: Id<"dv">
      let itv1!: Id<"itv">
      try {
        const pdf1 = await container.blobs.put(scope, lease, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]), {
          mime: "application/pdf",
          maxBytes: 1024,
        })
        const pdf2 = await container.blobs.put(scope, lease, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32]), {
          mime: "application/pdf",
          maxBytes: 1024,
        })
        const ids = await container.catalog.unitOfWork(scope, async (tx) => {
          const src = await tx.sources.create(scope, { kind: "upload", name: "Uploads", configJson: "{}" })
          const doc = await tx.documents.upsertByLocator(scope, { sourceId: src.id, locator: "rev.pdf", title: "Rev" })
          const v1 = await tx.versions.create(scope, {
            documentId: doc.id,
            versionNo: 1,
            pdfSha256: pdf1.sha256,
            sizeBytes: 6,
            pageCount: 1,
            state: "extracting",
          })
          const v2 = await tx.versions.create(scope, {
            documentId: doc.id,
            versionNo: 2,
            pdfSha256: pdf2.sha256,
            sizeBytes: 6,
            pageCount: 1,
            state: "extracting",
          })
          return { docId: doc.id, dv1: v1.id, dv2: v2.id }
        })
        dv1 = ids.dv1
        dv2 = ids.dv2

        const basePage = JSON.parse(readFileSync(path.join(FIXTURES_DIR, "table-page.json"), "utf8")) as CanonicalPage
        itv1 = idGen.next("itv")
        const p1: CanonicalPage = {
          ...basePage,
          workspaceId: scope.workspaceId,
          documentId: ids.docId,
          documentVersionId: dv1,
          textSha256: null,
          imageSha256: null,
          items: [
            {
              ...basePage.items[0],
              itemId: idGen.next("itm"),
              itemVersionId: itv1,
              title: "Original Good Revenue",
              searchText: "original good revenue 120.5",
              cropSha256: null,
            },
          ],
        }
        const s1 = await container.publish.stagePage(scope, lease, p1)
        const m1: CanonicalManifest = {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: scope.workspaceId,
          documentId: ids.docId,
          documentVersionId: dv1,
          versionNo: 1,
          pdfSha256: pdf1.sha256,
          pageCount: 1,
          extractorFingerprint: "fp_v1",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: clock.now().toISOString(),
          pages: [{ pageNo: 1, status: "ok", pageBlobSha256: s1.blobSha256, artifactId: s1.artifactId, itemCount: 1 }],
        }
        await container.publish.finalizeStaging(scope, lease, m1)

        // Finalize v2 with all failed pages -> transitions to failed
        const m2: CanonicalManifest = {
          ...m1,
          documentVersionId: dv2,
          versionNo: 2,
          pdfSha256: pdf2.sha256,
          pages: [{ pageNo: 1, status: "failed", pageBlobSha256: null, artifactId: null, itemCount: 0 }],
        }
        await container.publish.finalizeStaging(scope, lease, m2)
      } finally {
        await container.leases.release("blobs", "rev-setup", lease.epoch)
      }

      const pub1 = await container.publish.publishVersion(scope, { documentVersionId: dv1, ownerId: "w1" })
      expect(pub1.status).toBe("published")
      deleteSpy.mockClear()

      // Trying to publish the failed revision rejects and issues ZERO index deletes
      await expect(
        container.publish.publishVersion(scope, { documentVersionId: dv2, ownerId: "w2" }),
      ).rejects.toThrow()
      expect(deleteSpy).not.toHaveBeenCalled()

      const searchSvc = container.services.search
      if (!searchSvc) throw new Error("search service missing")
      // Previous version remains searchable!
      const res = await searchSvc.search(
        principal,
        { q: "original good revenue", mode: "keyword", limit: 5 },
        { requestId: "req-still-searchable" },
      )
      expect(res.data.map((h) => h.itemVersionId)).toEqual([itv1])
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
