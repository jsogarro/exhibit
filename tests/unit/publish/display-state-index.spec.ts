import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { CanonicalManifest } from "../../../core/domain/canonical/manifest.schema"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
import { deriveDisplayState } from "../../../core/domain/publish/display-state"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { drainWorkerJobs } from "../../integration/ingest/helpers"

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

describe("displayState follows index state (AC-34@M4)", () => {
  it("AC-34@M4: displayState follows index state (searchable while vectors are pending, ready after)", async () => {
    // Pure mapping check
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok"],
        indexState: { keywordState: "ready", vectorState: "pending" },
      }),
    ).toBe("searchable")
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok"],
        indexState: { keywordState: "ready", vectorState: "ready" },
      }),
    ).toBe("ready")

    // Live publish + index.vectors transition check
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-dstate-idx-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(44))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const embedTransport = createFakeGatewayTransport((req) => {
      const rawInput = req.payload.kind === "embeddings" ? req.payload.input : []
      const inputs = Array.isArray(rawInput) ? (rawInput as readonly string[]) : [rawInput]
      return {
        kind: "ok",
        payload: { embeddings: inputs.map(() => Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))) },
        actualModel: req.model,
        actualProvider: "OpenAI",
        inputTokens: 10,
        outputTokens: 0,
        providerCostUsd: 0.0001,
        latencyMs: 5,
      }
    })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: embedTransport,
    })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-dstate-m4",
    }

    try {
      const lease = await container.leases.acquire("blobs", "setup-dstate", 60_000)
      if (!lease) throw new Error("no blobs lease")
      let dvId!: Id<"dv">
      try {
        const pdfRef = await container.blobs.put(scope, lease, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]), {
          mime: "application/pdf",
          maxBytes: 1024,
        })
        const created = await container.catalog.unitOfWork(scope, async (tx) => {
          const src = await tx.sources.create(scope, { kind: "upload", name: "Uploads", configJson: "{}" })
          const doc = await tx.documents.upsertByLocator(scope, { sourceId: src.id, locator: "ds.pdf", title: "DS" })
          const ver = await tx.versions.create(scope, {
            documentId: doc.id,
            versionNo: 1,
            pdfSha256: pdfRef.sha256,
            sizeBytes: 6,
            pageCount: 1,
            state: "extracting",
          })
          return { docId: doc.id, dvId: ver.id }
        })
        dvId = created.dvId
        const page = {
          ...(JSON.parse(readFileSync(path.join(FIXTURES_DIR, "table-page.json"), "utf8")) as CanonicalPage),
          workspaceId: scope.workspaceId,
          documentId: created.docId,
          documentVersionId: dvId,
          textSha256: null,
          imageSha256: null,
        }
        page.items[0].cropSha256 = null
        const staged = await container.publish.stagePage(scope, lease, page)
        const manifest: CanonicalManifest = {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: scope.workspaceId,
          documentId: created.docId,
          documentVersionId: dvId,
          versionNo: 1,
          pdfSha256: pdfRef.sha256,
          pageCount: 1,
          extractorFingerprint: "fp_v1",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: clock.now().toISOString(),
          pages: [{ pageNo: 1, status: "ok", pageBlobSha256: staged.blobSha256, artifactId: staged.artifactId, itemCount: 1 }],
        }
        await container.publish.finalizeStaging(scope, lease, manifest)
      } finally {
        await container.leases.release("blobs", "setup-dstate", lease.epoch)
      }

      const pub = await container.publish.publishVersion(scope, { documentVersionId: dvId, ownerId: "worker-ds" })
      expect(pub.status).toBe("published")

      // Right after publish (before index.vectors runs): keyword_state=ready, vector_state=pending -> searchable
      const beforeVec = await container.publish.getDisplayState(scope, dvId)
      expect(beforeVec).toBe("searchable")

      // Run worker to drain index.vectors
      await drainWorkerJobs(container)
      const afterVec = await container.publish.getDisplayState(scope, dvId)
      expect(afterVec).toBe("ready")

      const sqlite = container.catalog as SqliteCatalogStore
      const stateRow = sqlite.writer.readOnly((db) =>
        db.prepare("select keyword_state, vector_state from index_state where workspace_id = ? and document_version_id = ?").get(
          scope.workspaceId,
          dvId,
        ) as { keyword_state: string; vector_state: string } | undefined,
      )
      expect(stateRow).toEqual({ keyword_state: "ready", vector_state: "ready" })
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
