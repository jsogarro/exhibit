import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Id } from "../../../core/domain/ids"

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

interface SeededWorkspace {
  readonly wsId: Id<"ws">
  readonly principal: LocalUserPrincipal
  readonly srcId: Id<"src">
  readonly docId: Id<"doc">
  readonly dvId: Id<"dv">
  readonly itemId: Id<"itm">
  readonly itvId: Id<"itv">
  readonly assetId: Id<"ast">
  readonly jobId: Id<"job">
}

describe("property/cross-workspace", () => {
  it("AC-52: two workspaces with identical content never see an id, title or byte of the other through any application service", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-iso-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

    try {
      const wsA = prepared.defaultWorkspaceId
      const wsB = await store.createWorkspace({ slug: "ws-b", name: "Workspace B", ownerId: prepared.localUserId })
      const now = clock.now().toISOString()

      // Identical PDF and crop bytes stored independently in each workspace
      const sharedPdf = new TextEncoder().encode("%PDF-1.4\nIDENTICAL_CONTENT_AC52\n%%EOF")
      const sharedPdfSha = createHash("sha256").update(sharedPdf).digest("hex")
      const sharedCrop = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      const sharedCropSha = createHash("sha256").update(sharedCrop).digest("hex")

      async function seed(wsId: Id<"ws">, tag: string): Promise<SeededWorkspace> {
        const principal: LocalUserPrincipal = {
          kind: "user",
          userId: prepared.localUserId,
          workspaceId: wsId,
          role: "owner",
          via: "local",
        }
        const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: `seed-${tag}` }
        const lease = await container.leases.acquire("blobs", `seed:${tag}`, 60_000)
        await container.blobs.put(scope, must(lease), sharedPdf, { mime: "application/pdf", maxBytes: 1024 * 1024 })
        await container.blobs.put(scope, must(lease), sharedCrop, { mime: "image/jpeg", maxBytes: 1024 * 1024 })
        await container.leases.release("blobs", `seed:${tag}`, must(lease).epoch)

        const srcId = idGen.next("src")
        const docId = idGen.next("doc")
        const dvId = idGen.next("dv")
        const itemId = idGen.next("itm")
        const itvId = idGen.next("itv")
        const assetId = idGen.next("ast")
        const jobId = idGen.next("job")

        await store.writer.write((db) => {
          db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Identical Source', '{}', ?)").run(wsId, srcId, now)
          db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'identical.pdf', 'Identical Document Title', ?)").run(wsId, docId, srcId, now)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, sharedPdfSha, sharedPdf.byteLength, now, now)
          db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status, render_sha256) values (?, ?, 1, 'ok', ?)").run(wsId, dvId, sharedCropSha)
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, now)
          db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, crop_sha256, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'Identical Chart Title', 1, 'Identical summary', 'identical revenue growth', ?, 'vlm', 'live', ?)").run(wsId, itvId, itemId, dvId, sharedCropSha, now)
          db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'crop', ?, 'image/jpeg', 1, 800, 600, 120, ?)").run(wsId, assetId, dvId, sharedCropSha, now)
          db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.preflight', 'queued', ?, 'iso-job', '{}', ?, ?)").run(wsId, jobId, now, now, now)
          db.prepare("insert into usage_ledger (workspace_id, id, user_id, request_id, task, source, rule_table_version, rule_id, model_requested, cache_hit, cost_micros, cost_source, status, created_at) values (?, ?, ?, 'req', 'ask_synthesis', 'web', 'v1', 'r1', 'm', 0, ?, 'provider', 'ok', ?)").run(wsId, idGen.next("ldg"), prepared.localUserId, tag === "A" ? 11_000 : 22_000, now)
        })

        await container.searchIndex.ensure()
        await container.searchIndex.upsert([
          {
            docId: itvId,
            workspaceId: wsId,
            corpusId: prepared.corpus.corpusId,
            documentId: docId,
            documentVersionId: dvId,
            itemId,
            kind: "chart",
            title: "Identical Chart Title",
            summary: "Identical summary",
            text: "identical revenue growth",
          },
        ])

        return { wsId, principal, srcId, docId, dvId, itemId, itvId, assetId, jobId }
      }

      const a = await seed(wsA, "A")
      const b = await seed(wsB, "B")

      for (const [me, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const otherIds = [other.docId, other.dvId, other.itemId, other.itvId, other.assetId, other.jobId, other.srcId]
        const assertNoForeignIds = (value: unknown): void => {
          const text = JSON.stringify(value)
          for (const fid of otherIds) {
            expect(text).not.toContain(fid)
          }
        }

        // documents service
        const docList = await must(container.services.documents).listDocuments(me.principal, {})
        expect(docList.data.map((d) => d.id)).toEqual([me.docId])
        assertNoForeignIds(docList)
        expect(await must(container.services.documents).getDocument(me.principal, other.docId)).toBeNull()
        expect(await must(container.services.documents).listVersions(me.principal, other.docId)).toBeNull()
        expect(
          (await must(container.services.documents).updateDocument(me.principal, other.docId, { title: "Hijack" }, { ifMatch: "*", requestId: "iso-patch" })).status,
        ).toBe("not_found")

        // items & itemSource services
        expect(await must(container.services.items).resolveItem(me.principal, other.itemId)).toBeNull()
        expect(await must(container.services.itemSource).getItemSource(me.principal, other.itemId)).toBeNull()

        // assets service (crop, page, pdf)
        expect(await must(container.services.assets).getAsset(me.principal, other.assetId, {})).toBeNull()
        expect(await must(container.services.assets).getVersionPdf(me.principal, other.docId, other.dvId, {})).toBeNull()

        // jobs service
        const jobList = await container.services.jobs.list(me.principal, { limit: 24 })
        expect(jobList.data.map((j) => j.id)).toEqual([me.jobId])
        assertNoForeignIds(jobList)
        expect(await container.services.jobs.get(me.principal, other.jobId)).toBeNull()
        expect(await container.services.jobs.events(me.principal, other.jobId, 0)).toBeNull()
        expect((await container.services.jobs.cancel(me.principal, other.jobId, { requestId: "iso-cancel" })).status).toBe("not_found")

        // ingest sources service
        const srcList = await must(container.services.ingest).listSources(me.principal)
        expect(srcList.map((s) => s.id)).toEqual([me.srcId])
        assertNoForeignIds(srcList)

        // search service
        const searchRes = await must(container.services.search).search(
          me.principal,
          { q: "identical revenue growth" },
          { requestId: "iso-search" },
        )
        expect(searchRes.data.length).toBeGreaterThanOrEqual(1)
        assertNoForeignIds(searchRes)

        // deletion service (cannot trash or restore foreign doc)
        expect(await must(container.services.deletion).trashDocument(me.principal, other.docId, { requestId: "iso-del" })).toBeNull()
        expect((await must(container.services.deletion).restoreDocument(me.principal, other.docId, { requestId: "iso-res" })).status).toBe("not_found")

        // usage service
        const usageRes = await must(container.services.usage).getReport(me.principal, {})
        expect(usageRes.totalCostMicros).toBe(me === a ? 11_000 : 22_000)
        assertNoForeignIds(usageRes)
      }
    } finally {
      await container.close()
      store.close()
    }
  })
})
