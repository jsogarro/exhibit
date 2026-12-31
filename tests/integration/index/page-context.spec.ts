import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"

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

describe("keyword indexing pageContext hydration and BM25 low-weight ranking", () => {
  it("populates distinct per-item pageContext from page.text_sha256 blobs, ranks title matches above pageContext, and survives missing blobs", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-page-ctx-"))
    const clock = { now: () => new Date("2026-12-27T05:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(103))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const ws = prep.defaultWorkspaceId
    const scope = { workspaceId: ws, actor: { kind: "user" as const, userId: prep.localUserId }, requestId: "req-w10c" }
    const principal = { kind: "user" as const, userId: prep.localUserId, workspaceId: ws, role: "owner" as const, via: "local" as const }

    try {
      const pageLines = [
        "SYNTHETIC BANKING REPORT 2026",
        "Table 1 Alpha Capital Summary",
        "Alpha CET1 capital 14,143 million",
        "Alpha standardized ratio 35.6% cobalt",
        ...Array.from({ length: 14 }, (_, i) => `Intervening narrative paragraph line ${String(i + 1)}`),
        "Table 2 Beta Liquidity Summary",
        "Beta total liquidity 88,912 billion",
        "Beta LCR buffer 127.4% quartz",
        "End of synthetic page footnotes",
      ]
      const pageTextBytes = new TextEncoder().encode(pageLines.join("\n"))
      const lease = await container.leases.acquire("blobs", "test-seed", 60_000)
      if (!lease) throw new Error("failed to acquire blobs lease")
      let textSha256: string
      try {
        const ref = await container.blobs.put(scope, lease, pageTextBytes, {
          mime: "text/plain",
          maxBytes: 1024 * 1024,
        })
        textSha256 = ref.sha256
      } finally {
        await container.leases.release("blobs", "test-seed", lease.epoch)
      }

      const now = clock.now().toISOString()
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itmTop = idGen.next("itm")
      const itmBottom = idGen.next("itm")
      const itmTitleHit = idGen.next("itm")
      const itmMissingBlob = idGen.next("itm")
      const itvTop = idGen.next("itv")
      const itvBottom = idGen.next("itv")
      const itvTitleHit = idGen.next("itv")
      const itvMissingBlob = idGen.next("itv")
      const pdfSha = "a".repeat(64)
      const missingTextSha = "b".repeat(64)

      const catDb = new BetterSqlite3(path.join(tmp, "catalog.db"))
      try {
        catDb.transaction(() => {
          catDb.prepare(
            "insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k-pdf', ?), (?, ?, 1, 'text/plain', 'k-missing', ?)",
          ).run(ws, pdfSha, now, ws, missingTextSha, now)
          catDb.prepare(
            "insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)",
          ).run(ws, srcId, prep.localUserId, now)
          catDb.prepare(
            "insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'syn.pdf', 'Synthetic Report', ?, ?)",
          ).run(ws, docId, srcId, prep.localUserId, now)
          catDb.prepare(
            "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 2, 'published', 1, ?, ?, ?)",
          ).run(ws, dvId, docId, pdfSha, prep.localUserId, now, now)
          catDb.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, ws, docId)

          // Page 1 has real text blob; Page 2 points to a missing text blob on disk
          catDb.prepare(
            "insert into page (workspace_id, document_version_id, page_no, has_text, text_sha256, status) values (?, ?, 1, 1, ?, 'ok'), (?, ?, 2, 1, ?, 'ok')",
          ).run(ws, dvId, textSha256, ws, dvId, missingTextSha)

          const insItem = catDb.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)")
          for (const id of [itmTop, itmBottom, itmTitleHit, itmMissingBlob]) insItem.run(ws, id, docId, now)

          const insItv = catDb.prepare(
            `insert into item_version (
               workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
               title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, search_text,
               extraction_method, status, created_at
             ) values (?, ?, ?, ?, ?, ?, 'table', ?, 1, ?, ?, ?, ?, ?, ?, 'stage1-vlm', 'live', ?)`,
          )
          insItv.run(ws, itvTop, itmTop, dvId, 1, 0, "Capital Ratios", "capital summary", 0.06, 0.08, 0.88, 0.16, "capital ratios summary", now)
          insItv.run(ws, itvBottom, itmBottom, dvId, 1, 1, "Liquidity Buffers", "liquidity summary", 0.06, 0.78, 0.88, 0.16, "liquidity buffers summary", now)
          insItv.run(ws, itvTitleHit, itmTitleHit, dvId, 2, 0, "Cobalt Exposure Overview", "cobalt title match", 0.06, 0.1, 0.88, 0.2, "cobalt exposure overview", now)
          insItv.run(ws, itvMissingBlob, itmMissingBlob, dvId, 2, 1, "Fallback Table", "fallback summary", 0.06, 0.5, 0.88, 0.2, "fallback table summary", now)
        })()
      } finally {
        catDb.close()
      }

      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("index/search missing")

      const idxRes = await indexSvc.indexKeywordForVersion(scope, dvId)
      expect(idxRes.indexed).toBe(4)

      // Inspect stored page_context in index.db: distinct per item on page 1, empty for missing blob on page 2
      const idxDb = new BetterSqlite3(path.join(tmp, "index", "index.db"), { readonly: true })
      try {
        const readCtx = (id: Id<"itv">) =>
          (idxDb.prepare("select page_context from search_doc where doc_id = ?").get(id) as { readonly page_context: string }).page_context
        const topCtx = readCtx(itvTop)
        const bottomCtx = readCtx(itvBottom)
        const missingCtx = readCtx(itvMissingBlob)

        expect(topCtx).toContain("14,143")
        expect(topCtx).not.toContain("88,912")
        expect(bottomCtx).toContain("88,912")
        expect(bottomCtx).not.toContain("14,143")
        expect(topCtx).not.toBe(bottomCtx)
        expect(missingCtx).toBe("")
      } finally {
        idxDb.close()
      }

      // Querying a number present only in page_context hits the right item and flags matchedOn: pageContext
      const numHit = await searchSvc.search(principal, { q: "14,143 35.6%", mode: "keyword", limit: 5 }, { requestId: "req-num-top" })
      expect(numHit.data[0]?.itemVersionId).toBe(itvTop)
      expect(numHit.data[0]?.matchedOn).toContain("pageContext")

      const bottomHit = await searchSvc.search(principal, { q: "88,912 127.4%", mode: "keyword", limit: 5 }, { requestId: "req-num-bot" })
      expect(bottomHit.data[0]?.itemVersionId).toBe(itvBottom)
      expect(bottomHit.data[0]?.matchedOn).toContain("pageContext")

      // BM25 low-weight check: title match ("Cobalt" in title, weight 5.0) outranks page_context match ("cobalt" in page_context, weight 0.5)
      const weightRes = await searchSvc.search(principal, { q: "cobalt", mode: "keyword", limit: 5 }, { requestId: "req-weight" })
      expect(weightRes.data.map((d) => d.itemVersionId)).toEqual([itvTitleHit, itvTop])

      // Reconcile hydrates pageContext for missing docs
      await container.searchIndex.deleteDocs([itvTop])
      const rec = await indexSvc.reconcile(scope)
      expect(rec.added).toBe(1)
      const afterRec = await searchSvc.search(principal, { q: "14,143", mode: "keyword", limit: 5 }, { requestId: "req-after-reconcile" })
      expect(afterRec.data[0]?.itemVersionId).toBe(itvTop)

      // Rebuild generation preserves pageContext hydration
      const rebuild = await indexSvc.rebuildGeneration(scope)
      expect(rebuild.indexed).toBe(4)
      const afterRebuild = await searchSvc.search(principal, { q: "88,912", mode: "keyword", limit: 5 }, { requestId: "req-after-rebuild" })
      expect(afterRebuild.data[0]?.itemVersionId).toBe(itvBottom)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
