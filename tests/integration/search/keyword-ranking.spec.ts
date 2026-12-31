import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "a".repeat(64)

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

describe("keyword ranking, AND-before-OR, control chars, and filters (ported legacy cases)", () => {
  it("ranks all-term AND matches ahead of one-term OR matches, flags OR-fallback weak, matches 7.3%, applies kind/document filters, and handles control characters safely", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-kw-rank-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(61))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const scope = { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user" as const, userId: prep.localUserId }, requestId: "seed" }
    const principal = { kind: "user" as const, userId: prep.localUserId, workspaceId: prep.defaultWorkspaceId, role: "owner" as const, via: "local" as const }

    try {
      const db = new BetterSqlite3(path.join(tmp, "catalog.db"))
      const now = clock.now().toISOString()
      const ws = prep.defaultWorkspaceId
      const src = idGen.next("src")
      const docA = idGen.next("doc")
      const docB = idGen.next("doc")
      const dvA = idGen.next("dv")
      const dvB = idGen.next("dv")
      const itmAnd = idGen.next("itm")
      const itmOr = idGen.next("itm")
      const itmNum = idGen.next("itm")
      const itvAnd = idGen.next("itv")
      const itvOr = idGen.next("itv")
      const itvNum = idGen.next("itv")
      const sha1 = "a".repeat(64)
      const sha2 = "b".repeat(64)

      db.transaction(() => {
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k1', ?), (?, ?, 1, 'application/pdf', 'k2', ?)").run(ws, sha1, now, ws, sha2, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(ws, src, prep.localUserId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'a.pdf', 'Doc A', ?, ?), (?, ?, ?, 'b.pdf', 'Doc B', ?, ?)").run(ws, docA, src, prep.localUserId, now, ws, docB, src, prep.localUserId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?), (?, ?, ?, 1, ?, 1, 1, 'published', 2, ?, ?, ?)").run(ws, dvA, docA, sha1, prep.localUserId, now, now, ws, dvB, docB, sha2, prep.localUserId, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvA, ws, docA)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvB, ws, docB)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok'), (?, ?, 1, 'ok')").run(ws, dvA, ws, dvB)

        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?), (?, ?, ?, 'table', ?), (?, ?, ?, 'chart', ?)").run(ws, itmAnd, docA, now, ws, itmOr, docB, now, ws, itmNum, docA, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Bank Leverage Ratio', 1, 's', 'bank leverage ratio quarterly', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 0, 'table', 'Bank Bank Bank Summary', 1, 's', 'bank bank bank bank summary', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 1, 'chart', 'Yield Spread 7.3%', 1, 's', 'yield spread 7.3% bps', 'vlm', 'live', ?)").run(ws, itvAnd, itmAnd, dvA, now, ws, itvOr, itmOr, dvB, now, ws, itvNum, itmNum, dvA, now)
      })()
      db.close()

      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("index/search missing")
      await indexSvc.indexKeywordForVersion(scope, dvA)
      await indexSvc.indexKeywordForVersion(scope, dvB)

      // 1. All-term AND match ranks ahead of one-term OR match, and OR-fallback hit is flagged weak
      const andOr = await searchSvc.search(
        principal,
        { q: "bank leverage", mode: "keyword", limit: 10 },
        { requestId: "req-and-or" },
      )
      expect(andOr.data.map((d) => d.itemVersionId)).toEqual([itvAnd, itvOr])
      expect(andOr.data[0].strength).toBe("strong")
      expect(andOr.data[1].strength).toBe("weak")

      // 2. Number query 7.3% ranks the matching item first
      const numRes = await searchSvc.search(
        principal,
        { q: "7.3%", mode: "keyword", limit: 10 },
        { requestId: "req-num" },
      )
      expect(numRes.data[0].itemVersionId).toBe(itvNum)

      // 3. Kind and document filters apply cleanly
      const filtered = await searchSvc.search(
        principal,
        { q: "bank", mode: "keyword", filters: { kind: "table", documentId: docB }, limit: 10 },
        { requestId: "req-filt" },
      )
      expect(filtered.data.map((d) => d.itemVersionId)).toEqual([itvOr])

      // 4. Control characters and FTS syntax characters via HTTP GET /v1/search return 200 safely
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const ctrlRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/search?q=${encodeURIComponent("bank\u0000\u001F\"NEAR/3\" leverage")}&mode=keyword`, {
          method: "GET",
          headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
        }),
      )
      expect(ctrlRes.status).toBe(200)
      const ctrlBody = (await ctrlRes.json()) as { data: { itemVersionId: string }[] }
      expect(ctrlBody.data.map((d) => d.itemVersionId)).toContain(itvAnd)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
