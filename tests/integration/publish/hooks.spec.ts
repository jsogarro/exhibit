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

async function createStagedVersion(seed: number) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-publish-hooks-"))
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  const idGen = createIdGen(clock, seededEntropy(seed))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const config = loadConfig({ CS_DATA_ROOT: tmp }).config
  const container = compose(config, { clock, idGen, role: "worker" })
  const sqlite = container.catalog as SqliteCatalogStore
  const scope: WorkspaceScope = {
    workspaceId: prep.defaultWorkspaceId,
    actor: { kind: "user", userId: prep.localUserId },
    requestId: "req_w08_hooks",
  }

  const blobsLease = await container.leases.acquire("blobs", "hooks-setup", 60_000)
  if (!blobsLease) throw new Error("no blobs lease")
  let docId!: Id<"doc">
  let dvId!: Id<"dv">
  try {
    const pdfRef = await container.blobs.put(
      scope,
      blobsLease,
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x35]),
      { mime: "application/pdf", maxBytes: 1024 * 1024 },
    )
    const created = await container.catalog.unitOfWork(scope, async (tx) => {
      const src = await tx.sources.create(scope, {
        kind: "upload",
        name: "Uploads",
        configJson: "{}",
      })
      const doc = await tx.documents.upsertByLocator(scope, {
        sourceId: src.id,
        locator: "hooks.pdf",
        title: "Hooks Test",
      })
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
    docId = created.docId
    dvId = created.dvId

    const page = {
      ...loadPageFixture("table-page.json"),
      workspaceId: scope.workspaceId,
      documentId: docId,
      documentVersionId: dvId,
      textSha256: null,
      imageSha256: null,
    }
    page.items[0].cropSha256 = null
    const staged = await container.publish.stagePage(scope, blobsLease, page)
    const manifest: CanonicalManifest = {
      schema: "cs.extraction.doc/1",
      schemaVersion: 1,
      workspaceId: scope.workspaceId,
      documentId: docId,
      documentVersionId: dvId,
      versionNo: 1,
      pdfSha256: pdfRef.sha256,
      pageCount: 1,
      extractorFingerprint: "fp_v1",
      routePolicyVersion: "routes-2026-12-24.1",
      renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
      createdAt: clock.now().toISOString(),
      pages: [
        { pageNo: 1, status: "ok", pageBlobSha256: staged.blobSha256, artifactId: staged.artifactId, itemCount: 1 },
      ],
    }
    await container.publish.finalizeStaging(scope, blobsLease, manifest)
  } finally {
    await container.leases.release("blobs", "hooks-setup", blobsLease.epoch)
  }

  return { tmp, container, sqlite, scope, docId, dvId }
}

describe("publish hook lifecycle and transactional job enqueue", () => {
  it("AC-31: beforeFlip hooks run before the transaction, inTransaction hooks inside it and afterCommit hooks after it; a failing beforeFlip hook leaves the pointer unflipped", async () => {
    // Part 1: order of execution across all three hook slots
    const env1 = await createStagedVersion(301)
    try {
      const trace: string[] = []
      env1.container.publishHooks.registerBeforeFlip({
        name: "first-before",
        run: () => {
          const ptr = env1.sqlite.writer.readOnly((db) =>
            (db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(
              env1.scope.workspaceId,
              env1.docId,
            ) as { published_version_id: string | null }).published_version_id,
          )
          trace.push(`beforeFlip:ptr=${String(ptr)}`)
        },
      })
      env1.container.publishHooks.registerInTransaction({
        name: "first-in-tx",
        run: (ctx) => {
          trace.push(`inTransaction:seq=${String(ctx.publishSeq)}`)
        },
      })
      env1.container.publishHooks.registerAfterCommit({
        name: "first-after",
        run: () => {
          const ptr = env1.sqlite.writer.readOnly((db) =>
            (db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(
              env1.scope.workspaceId,
              env1.docId,
            ) as { published_version_id: string | null }).published_version_id,
          )
          trace.push(`afterCommit:ptr=${String(ptr === env1.dvId)}`)
        },
      })

      const res = await env1.container.publish.publishVersion(env1.scope, {
        documentVersionId: env1.dvId,
        ownerId: "worker-hooks-1",
      })
      expect(res.status).toBe("published")
      expect(trace).toEqual(["beforeFlip:ptr=null", "inTransaction:seq=1", "afterCommit:ptr=true"])
    } finally {
      await env1.container.close()
      rmSync(env1.tmp, { recursive: true, force: true })
    }

    // Part 2: failing beforeFlip hook aborts before the transaction and leaves pointer unflipped
    const env2 = await createStagedVersion(302)
    try {
      const called: string[] = []
      env2.container.publishHooks.registerBeforeFlip({
        name: "failing-before",
        run: () => {
          called.push("beforeFlip")
          throw new Error("document is trashed")
        },
      })
      env2.container.publishHooks.registerInTransaction({
        name: "should-not-run",
        run: () => {
          called.push("inTransaction")
        },
      })
      env2.container.publishHooks.registerAfterCommit({
        name: "should-not-run-after",
        run: () => {
          called.push("afterCommit")
        },
      })

      await expect(
        env2.container.publish.publishVersion(env2.scope, {
          documentVersionId: env2.dvId,
          ownerId: "worker-hooks-2",
        }),
      ).rejects.toThrow("document is trashed")

      expect(called).toEqual(["beforeFlip"])
      const ptr = env2.sqlite.writer.readOnly((db) =>
        (db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(
          env2.scope.workspaceId,
          env2.docId,
        ) as { published_version_id: string | null }).published_version_id,
      )
      expect(ptr).toBeNull()
    } finally {
      await env2.container.close()
      rmSync(env2.tmp, { recursive: true, force: true })
    }
  })

  it("AC-31: a job enqueued by an inTransaction hook exists if and only if the flip committed", async () => {
    // Case A: failure after the enqueuing hook rolls back both the flip and the job
    const envRollback = await createStagedVersion(303)
    try {
      envRollback.container.publishHooks.registerInTransaction({
        name: "enqueue-vectors",
        run: async (ctx) => {
          await ctx.tx.jobs.enqueue({
            type: "index.vectors",
            idempotencyKey: `index.vectors:${ctx.documentVersionId}:${String(ctx.publishSeq)}`,
            payloadJson: JSON.stringify({ documentVersionId: ctx.documentVersionId }),
          })
        },
      })
      envRollback.container.publishHooks.registerInTransaction({
        name: "boom-after-enqueue",
        run: () => {
          throw new Error("simulated failure inside publish transaction")
        },
      })

      await expect(
        envRollback.container.publish.publishVersion(envRollback.scope, {
          documentVersionId: envRollback.dvId,
          ownerId: "worker-hooks-3",
        }),
      ).rejects.toThrow("simulated failure inside publish transaction")

      const afterRollback = envRollback.sqlite.writer.readOnly((db) => ({
        ptr: (db
          .prepare("select published_version_id from document where workspace_id = ? and id = ?")
          .get(envRollback.scope.workspaceId, envRollback.docId) as { published_version_id: string | null })
          .published_version_id,
        jobs: (db
          .prepare("select count(*) as n from job where workspace_id = ? and type = 'index.vectors'")
          .get(envRollback.scope.workspaceId) as { n: number }).n,
      }))
      expect(afterRollback.ptr).toBeNull()
      expect(afterRollback.jobs).toBe(0)
    } finally {
      await envRollback.container.close()
      rmSync(envRollback.tmp, { recursive: true, force: true })
    }

    // Case B: committed flip leaves exactly one job
    const envCommit = await createStagedVersion(304)
    try {
      envCommit.container.publishHooks.registerInTransaction({
        name: "enqueue-vectors",
        run: async (ctx) => {
          await ctx.tx.jobs.enqueue({
            type: "index.vectors",
            idempotencyKey: `index.vectors:${ctx.documentVersionId}:${String(ctx.publishSeq)}`,
            payloadJson: JSON.stringify({ documentVersionId: ctx.documentVersionId }),
          })
        },
      })

      const res = await envCommit.container.publish.publishVersion(envCommit.scope, {
        documentVersionId: envCommit.dvId,
        ownerId: "worker-hooks-4",
      })
      expect(res.status).toBe("published")

      const afterCommit = envCommit.sqlite.writer.readOnly((db) => ({
        ptr: (db
          .prepare("select published_version_id from document where workspace_id = ? and id = ?")
          .get(envCommit.scope.workspaceId, envCommit.docId) as { published_version_id: string | null })
          .published_version_id,
        jobs: (db
          .prepare("select count(*) as n from job where workspace_id = ? and type = 'index.vectors'")
          .get(envCommit.scope.workspaceId) as { n: number }).n,
      }))
      expect(afterCommit.ptr).toBe(envCommit.dvId)
      expect(afterCommit.jobs).toBe(1)
    } finally {
      await envCommit.container.close()
      rmSync(envCommit.tmp, { recursive: true, force: true })
    }
  })
})
