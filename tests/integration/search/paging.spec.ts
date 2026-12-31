import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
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

function authHeaders(): Record<string, string> {
  return { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }
}

function seedItems(params: { readonly dbPath: string; readonly wsId: Id<"ws">; readonly userId: Id<"usr">; readonly count: number }) {
  const { dbPath, wsId, userId, count } = params
  const db = new BetterSqlite3(dbPath)
  const now = "2026-12-24T12:00:00.000Z"
  const srcId = "src_01J00000000000000000000001" as Id<"src">
  const docId = "doc_01J00000000000000000000001" as Id<"doc">
  const dvId = "dv_01J00000000000000000000001" as Id<"dv">
  const sha = "a".repeat(64)

  db.transaction(() => {
    db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k', ?)").run(wsId, sha, now)
    db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(wsId, srcId, userId, now)
    db.prepare("insert or ignore into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'p.pdf', 'Paging Doc', ?, ?)").run(wsId, docId, srcId, userId, now)
    db.prepare("insert or ignore into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(wsId, dvId, docId, sha, userId, now, now)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert or ignore into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)

    const insItm = db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)")
    const insItv = db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, ?, ?, ?, 1, 's', ?, 'vlm', 'live', ?)")
    for (let i = 1; i <= count; i += 1) {
      const s = String(i).padStart(6, "0")
      const kind = i % 3 === 0 ? "table" : "chart"
      const itmId = `itm_01J00000000000000000${s}` as Id<"itm">
      const itvId = `itv_01J00000000000000000${s}` as Id<"itv">
      insItm.run(wsId, itmId, docId, kind, now)
      insItv.run(wsId, itvId, itmId, dvId, i, kind, `Metric ${s}`, `metric alpha common_${s}`, now)
    }
  })()
  db.close()
  return { docId, dvId }
}

function insertEarlyItem(params: { readonly dbPath: string; readonly wsId: Id<"ws">; readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly now: string }): void {
  const db = new BetterSqlite3(params.dbPath)
  try {
    const newItm = "itm_01A00000000000000000000000"
    const newItv = "itv_01A00000000000000000000000"
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(params.wsId, newItm, params.docId, params.now)
    db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 999, 'chart', 'Inserted Early', 1, 's', 'inserted early', 'vlm', 'live', ?)").run(params.wsId, newItv, newItm, params.dvId, params.now)
  } finally {
    db.close()
  }
}

describe("keyset browse and search pagination", () => {
  it("AC-44: listing 250 items with limit=100 returns 3 pages without duplicates or gaps while another request inserts items", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-paging-250-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(44))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })

    try {
      const { docId, dvId } = seedItems({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, count: 250 })
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

      const collected: string[] = []
      let cursor: string | null = null
      let pages = 0

      for (let step = 0; step < 5; step += 1) {
        const url = cursor
          ? `http://127.0.0.1:3000/v1/items?limit=100&cursor=${encodeURIComponent(cursor)}`
          : "http://127.0.0.1:3000/v1/items?limit=100"
        const res = await dispatch(new Request(url, { method: "GET", headers: authHeaders() }))
        expect(res.status).toBe(200)
        const body = (await res.json()) as { data: { itemVersionId: string }[]; page: { nextCursor: string | null; hasMore: boolean } }
        pages += 1
        collected.push(...body.data.map((d) => d.itemVersionId))
        if (pages === 1) {
          insertEarlyItem({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, docId, dvId, now: clock.now().toISOString() })
        }
        if (!body.page.hasMore) break
        cursor = body.page.nextCursor
      }

      expect(pages).toBe(3)
      expect(collected).toHaveLength(250)
      expect(new Set(collected).size).toBe(250)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-44: a tampered cursor is 400 invalid_cursor and limit=101 is 400", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-paging-tamper-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(45))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })

    try {
      seedItems({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, count: 5 })
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

      const page1 = await dispatch(new Request("http://127.0.0.1:3000/v1/items?limit=2", { method: "GET", headers: authHeaders() }))
      const b1 = (await page1.json()) as { page: { nextCursor: string } }
      expect(b1.page.nextCursor).toBeTruthy()

      const tampered = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items?limit=2&cursor=${encodeURIComponent(`${b1.page.nextCursor}tamper`)}`, {
          method: "GET",
          headers: authHeaders(),
        }),
      )
      expect(tampered.status).toBe(400)
      expect(((await tampered.json()) as { code: string }).code).toBe("invalid_cursor")

      const overLimitItems = await dispatch(new Request("http://127.0.0.1:3000/v1/items?limit=101", { method: "GET", headers: authHeaders() }))
      expect(overLimitItems.status).toBe(400)

      const overLimitSearch = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=alpha&limit=101", { method: "GET", headers: authHeaders() }))
      expect(overLimitSearch.status).toBe(400)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-44: concatenated search pages equal one larger request; beyond depth 200 depthLimited is true; keyword mode reports total.exact; facets count the whole filter", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-paging-depth-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(46))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const scope = { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user" as const, userId: prep.localUserId }, requestId: "seed" }

    try {
      const { dvId } = seedItems({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, count: 220 })
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index missing")
      await indexSvc.indexKeywordForVersion(scope, dvId)

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

      // Concatenated 3 pages of 10 == 1 page of 30
      const bigRes = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=alpha&mode=keyword&limit=30", { method: "GET", headers: authHeaders() }))
      const bigBody = (await bigRes.json()) as {
        data: { itemVersionId: string }[]
        facets: { kinds: { chart: number; table: number } }
        meta: { total: { value: number; exact: boolean }; depthLimited: boolean }
      }
      expect(bigBody.meta.total).toEqual({ value: 220, exact: true })
      // Facets count the WHOLE filter (220 items), not the 30 returned!
      expect(bigBody.facets.kinds.chart + bigBody.facets.kinds.table).toBe(220)

      const concatIds: string[] = []
      let cur: string | null = null
      for (let i = 0; i < 3; i += 1) {
        const u = cur
          ? `http://127.0.0.1:3000/v1/search?q=alpha&mode=keyword&limit=10&cursor=${encodeURIComponent(cur)}`
          : "http://127.0.0.1:3000/v1/search?q=alpha&mode=keyword&limit=10"
        const r = await dispatch(new Request(u, { method: "GET", headers: authHeaders() }))
        const b = (await r.json()) as { data: { itemVersionId: string }[]; page: { nextCursor: string | null } }
        concatIds.push(...b.data.map((d) => d.itemVersionId))
        cur = b.page.nextCursor
      }
      expect(concatIds).toEqual(bigBody.data.map((d) => d.itemVersionId))

      // Walk to depth 200 (2 pages of 100) -> depthLimited becomes true and nextCursor is null!
      const p1 = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=alpha&mode=keyword&limit=100", { method: "GET", headers: authHeaders() }))).json()) as {
        page: { nextCursor: string | null }
        meta: { depthLimited: boolean }
      }
      expect(p1.meta.depthLimited).toBe(false)
      expect(p1.page.nextCursor).toBeTruthy()

      const p1Cursor = p1.page.nextCursor
      if (!p1Cursor) throw new Error("expected p1 nextCursor")
      const p2 = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/search?q=alpha&mode=keyword&limit=100&cursor=${encodeURIComponent(p1Cursor)}`, { method: "GET", headers: authHeaders() }))).json()) as {
        data: unknown[]
        page: { nextCursor: string | null; hasMore: boolean }
        meta: { depthLimited: boolean }
      }
      expect(p2.data).toHaveLength(100)
      expect(p2.meta.depthLimited).toBe(true)
      expect(p2.page.nextCursor).toBeNull()
      expect(p2.page.hasMore).toBe(false)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
