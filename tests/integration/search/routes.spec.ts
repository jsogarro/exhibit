import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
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

function authHeaders(): Record<string, string> {
  return { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }
}

describe("search suggest and item detail routes", () => {
  it("api: GET /v1/search/suggest returns at most 8 prefix suggestions with no gateway call and no write; GET /v1/items/{id} returns the item, and ?version= a superseded one with supersededBy", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-routes-s-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(55))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const transport = createFakeGatewayTransport([])
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: transport,
    })
    const sqlite = container.catalog as SqliteCatalogStore

    try {
      const db = new BetterSqlite3(path.join(tmp, "catalog.db"))
      const now = clock.now().toISOString()
      const ws1 = prep.defaultWorkspaceId
      const ws2 = idGen.next("ws")
      const src1 = idGen.next("src")
      const src2 = idGen.next("src")
      const doc1 = idGen.next("doc")
      const doc2 = idGen.next("doc")
      const dv1Old = idGen.next("dv")
      const dv1Live = idGen.next("dv")
      const dv2 = idGen.next("dv")
      const itm1 = idGen.next("itm")
      const itv1Old = idGen.next("itv")
      const itv1Live = idGen.next("itv")
      const otherItm = idGen.next("itm")
      const otherItv = idGen.next("itv")
      const sha1 = "a".repeat(64)
      const sha2 = "b".repeat(64)

      db.transaction(() => {
        // Seed 12 matching titles in ws1 (to test cap of 8) plus a superseded version of itm1
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k1', ?), (?, ?, 1, 'application/pdf', 'k2', ?)").run(ws1, sha1, now, ws1, sha2, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(ws1, src1, prep.localUserId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'd.pdf', 'D', ?, ?)").run(ws1, doc1, src1, prep.localUserId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at, superseded_at) values (?, ?, ?, 1, ?, 1, 1, 'superseded', 1, ?, ?, ?, ?), (?, ?, ?, 2, ?, 1, 1, 'published', 2, ?, ?, ?, null)").run(ws1, dv1Old, doc1, sha1, prep.localUserId, now, now, now, ws1, dv1Live, doc1, sha2, prep.localUserId, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv1Live, ws1, doc1)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok'), (?, ?, 1, 'ok')").run(ws1, dv1Old, ws1, dv1Live)

        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(ws1, itm1, doc1, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Revenue Old', 1, 's', 'revenue old', 'vlm', 'superseded', ?), (?, ?, ?, ?, 1, 0, 'chart', 'Revenue 01', 1, 's', 'revenue live', 'vlm', 'live', ?)").run(ws1, itv1Old, itm1, dv1Old, now, ws1, itv1Live, itm1, dv1Live, now)

        for (let i = 2; i <= 12; i += 1) {
          const idI = idGen.next("itm")
          const idV = idGen.next("itv")
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(ws1, idI, doc1, now)
          db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, ?, 'chart', ?, 1, 's', ?, 'vlm', 'live', ?)").run(ws1, idV, idI, dv1Live, i, `Revenue ${String(i).padStart(2, "0")}`, `revenue ${String(i)}`, now)
        }

        // Seed another workspace ws2 with its own item (must return 404 to ws1)
        db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'other', 'Other', ?)").run(ws2, now)
        db.prepare("insert into audit_prune_mark (workspace_id, before_seq) values (?, 0)").run(ws2)
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k3', ?)").run(ws2, sha1, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U2', '{}', 'active', ?, ?)").run(ws2, src2, prep.localUserId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'o.pdf', 'O', ?, ?)").run(ws2, doc2, src2, prep.localUserId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(ws2, dv2, doc2, sha1, prep.localUserId, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv2, ws2, doc2)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ws2, dv2)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(ws2, otherItm, doc2, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Revenue Secret WS2', 1, 's', 'secret', 'vlm', 'live', ?)").run(ws2, otherItv, otherItm, dv2, now)
      })()
      db.close()

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })

      const auditBefore = sqlite.writer.readOnly((d) => (d.prepare("select count(*) as n from audit_event").get() as { n: number }).n)

      // Suggest returns <= 8 prefix suggestions, no ws2 titles, 0 gateway calls, 0 writes
      const sugRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search/suggest?q=Rev", { method: "GET", headers: authHeaders() }),
      )
      expect(sugRes.status).toBe(200)
      const sugBody = (await sugRes.json()) as { suggestions: readonly string[] }
      expect(sugBody.suggestions.length).toBe(8)
      expect(sugBody.suggestions.every((s) => s.toLowerCase().startsWith("rev"))).toBe(true)
      expect(sugBody.suggestions).not.toContain("Revenue Secret WS2")
      expect(transport.requests.length).toBe(0)
      expect(sqlite.writer.readOnly((d) => (d.prepare("select count(*) as n from audit_event").get() as { n: number }).n)).toBe(auditBefore)

      // GET /v1/items/{id} returns live version
      const liveRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${itm1}`, { method: "GET", headers: authHeaders() }),
      )
      expect(liveRes.status).toBe(200)
      const liveBody = (await liveRes.json()) as { itemId: string; itemVersionId: string; supersededBy: string | null }
      expect(liveBody.itemId).toBe(itm1)
      expect(liveBody.itemVersionId).toBe(itv1Live)
      expect(liveBody.supersededBy).toBeNull()

      // GET /v1/items/{id}?version=itv1Old returns superseded version with supersededBy = itv1Live
      const oldRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${itm1}?version=${itv1Old}`, { method: "GET", headers: authHeaders() }),
      )
      expect(oldRes.status).toBe(200)
      const oldBody = (await oldRes.json()) as { itemId: string; itemVersionId: string; supersededBy: string | null }
      expect(oldBody.itemVersionId).toBe(itv1Old)
      expect(oldBody.supersededBy).toBe(itv1Live)

      // Another workspace's item is 404
      const foreignRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${otherItm}`, { method: "GET", headers: authHeaders() }),
      )
      expect(foreignRes.status).toBe(404)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-44: GET/POST /v1/search and GET /v1/items return catalog metadata on hits, newest-first groups, and publisher/series/edition/document-title facets across the whole filter", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-routes-meta-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(118))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const transport = createFakeGatewayTransport([])
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: transport,
    })
    const sqlite = container.catalog as SqliteCatalogStore

    try {
      const db = new BetterSqlite3(path.join(tmp, "catalog.db"))
      const now = clock.now().toISOString()
      const ws = prep.defaultWorkspaceId
      const userId = prep.localUserId
      const src = idGen.next("src")

      const pubFed = idGen.next("pub")
      const pubImf = idGen.next("pub")
      const serFsr = idGen.next("pser")
      const serGfsr = idGen.next("pser")
      const ednMay24 = idGen.next("edn")
      const ednNov25 = idGen.next("edn")
      const ednPubOnly = idGen.next("edn")

      const docOld = idGen.next("doc")
      const docNew = idGen.next("doc")
      const docFallback = idGen.next("doc")
      const docUncat = idGen.next("doc")
      const docTrashed = idGen.next("doc")

      const dvOld = idGen.next("dv")
      const dvOldSup = idGen.next("dv")
      const dvNew = idGen.next("dv")
      const dvFallback = idGen.next("dv")
      const dvUncat = idGen.next("dv")
      const dvTrashed = idGen.next("dv")

      const shas = ["1", "2", "3", "4", "5", "6"].map((c) => c.repeat(64))

      db.transaction(() => {
        for (let i = 0; i < shas.length; i += 1) {
          db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', ?, ?)").run(ws, shas[i], `k${String(i)}`, now)
        }
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(ws, src, userId, now)

        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Federal Reserve', 'fed'), (?, ?, 'IMF', 'imf')").run(ws, pubFed, ws, pubImf)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Financial Stability Report', 'fsr'), (?, ?, ?, 'Global Financial Stability Report', 'gfsr')").run(ws, serFsr, pubFed, ws, serGfsr, pubImf)
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'May 2024', '2024-05', '2024-05-10'), (?, ?, ?, 'Nov 2025', '2025-11', '2025-11-12'), (?, ?, ?, 'Oct 2025 Special', null, '2025-10-15')").run(ws, ednMay24, serFsr, ws, ednNov25, serFsr, ws, ednPubOnly, serGfsr)

        const insDoc = db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_by, created_at, deleted_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        insDoc.run(ws, docOld, src, "old.pdf", "FSR May 2024", pubFed, serFsr, ednMay24, userId, now, null)
        insDoc.run(ws, docNew, src, "new.pdf", "FSR Nov 2025", pubFed, serFsr, ednNov25, userId, now, null)
        insDoc.run(ws, docFallback, src, "fb.pdf", "GFSR Oct 2025", pubImf, serGfsr, ednPubOnly, userId, now, null)
        insDoc.run(ws, docUncat, src, "uncat.pdf", "Uncategorized Note", null, null, null, userId, now, null)
        insDoc.run(ws, docTrashed, src, "trash.pdf", "Trashed Report", pubImf, serGfsr, ednPubOnly, userId, now, now)

        const insDv = db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at, superseded_at) values (?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)")
        insDv.run(ws, dvOldSup, docOld, 1, shas[5], "superseded", 1, userId, now, now, now)
        insDv.run(ws, dvOld, docOld, 2, shas[0], "published", 2, userId, now, now, null)
        insDv.run(ws, dvNew, docNew, 1, shas[1], "published", 3, userId, now, now, null)
        insDv.run(ws, dvFallback, docFallback, 1, shas[2], "published", 4, userId, now, now, null)
        insDv.run(ws, dvUncat, docUncat, 1, shas[3], "published", 5, userId, now, now, null)
        insDv.run(ws, dvTrashed, docTrashed, 1, shas[4], "published", 6, userId, now, now, null)

        const updPub = db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?")
        for (const [d, v] of [[docOld, dvOld], [docNew, dvNew], [docFallback, dvFallback], [docUncat, dvUncat], [docTrashed, dvTrashed]] as const) {
          updPub.run(v, ws, d)
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ws, v)
        }
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ws, dvOldSup)

        const addItem = (p: { readonly docId: string; readonly dvId: string; readonly ordinal: number; readonly kind: "chart" | "table"; readonly title: string; readonly status: "live" | "superseded" }) => {
          const itm = idGen.next("itm")
          const itv = idGen.next("itv")
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(ws, itm, p.docId, p.kind, now)
          db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, ?, ?, ?, 1, 's', ?, 'vlm', ?, ?)").run(ws, itv, itm, p.dvId, p.ordinal, p.kind, p.title, `liquidity stress ${p.title.toLowerCase()}`, p.status, now)
        }

        // Superseded row in docOld (must be excluded from facets)
        addItem({ docId: docOld, dvId: dvOldSup, ordinal: 0, kind: "chart", title: "Liquidity Old Superseded", status: "superseded" })
        // Live rows across 4 non-trashed docs (total 5 live items)
        addItem({ docId: docOld, dvId: dvOld, ordinal: 0, kind: "chart", title: "Liquidity Buffer 2024", status: "live" })
        addItem({ docId: docNew, dvId: dvNew, ordinal: 0, kind: "chart", title: "Liquidity Buffer 2025 A", status: "live" })
        addItem({ docId: docNew, dvId: dvNew, ordinal: 1, kind: "table", title: "Liquidity Buffer 2025 B", status: "live" })
        addItem({ docId: docFallback, dvId: dvFallback, ordinal: 0, kind: "chart", title: "Liquidity Fallback Date", status: "live" })
        addItem({ docId: docUncat, dvId: dvUncat, ordinal: 0, kind: "table", title: "Liquidity Uncategorized", status: "live" })
        // Trashed doc row (must be excluded from facets)
        addItem({ docId: docTrashed, dvId: dvTrashed, ordinal: 0, kind: "chart", title: "Liquidity Trashed", status: "live" })
      })()
      db.close()

      const scope = { workspaceId: ws, actor: { kind: "user" as const, userId }, requestId: "seed-meta" }
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index missing")
      for (const dvId of [dvOld, dvNew, dvFallback, dvUncat]) {
        await indexSvc.indexKeywordForVersion(scope, dvId)
      }

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const auditBefore = sqlite.writer.readOnly((d) => (d.prepare("select count(*) as n from audit_event").get() as { n: number }).n)

      // GET /v1/search with limit=1 and groupBy=document
      const getPage1 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search?q=liquidity&limit=1", { method: "GET", headers: authHeaders() }),
      )
      expect(getPage1.status).toBe(200)
      const getPage1Body = (await getPage1.json()) as {
        data: { publisherName: string | null; seriesName: string | null; editionLabel: string | null; editionPeriod: string | null }[]
        facets: {
          kinds: { chart: number; table: number }
          documents: { id: string; title: string | null; count: number }[]
          publishers: { id: string; name: string; count: number }[]
          series: { id: string; publisherId: string; name: string; count: number }[]
          editions: { period: string; count: number }[]
        }
      }
      expect(getPage1Body.data).toHaveLength(1)
      expect("publisherName" in getPage1Body.data[0]).toBe(true)
      expect("seriesName" in getPage1Body.data[0]).toBe(true)
      expect("editionLabel" in getPage1Body.data[0]).toBe(true)
      expect("editionPeriod" in getPage1Body.data[0]).toBe(true)
      // Facets count ALL 5 filtered live items, not page size 1, and exclude trashed + superseded
      expect(getPage1Body.facets.kinds).toEqual({ chart: 3, table: 2 })
      expect(getPage1Body.facets.publishers).toEqual([
        { id: pubFed, name: "Federal Reserve", count: 3 },
        { id: pubImf, name: "IMF", count: 1 },
      ])
      expect(getPage1Body.facets.series).toEqual([
        { id: serFsr, publisherId: pubFed, name: "Financial Stability Report", count: 3 },
        { id: serGfsr, publisherId: pubImf, name: "Global Financial Stability Report", count: 1 },
      ])
      expect(getPage1Body.facets.editions).toEqual([
        { period: "2025-11", count: 2 },
        { period: "2025-10-15", count: 1 },
        { period: "2024-05", count: 1 },
      ])
      const docFacetMap = new Map(getPage1Body.facets.documents.map((d) => [d.id, d]))
      expect(docFacetMap.get(docNew)).toEqual({ id: docNew, title: "FSR Nov 2025", count: 2 })
      expect(docFacetMap.get(docOld)).toEqual({ id: docOld, title: "FSR May 2024", count: 1 })
      expect(docFacetMap.get(docFallback)).toEqual({ id: docFallback, title: "GFSR Oct 2025", count: 1 })
      expect(docFacetMap.get(docUncat)).toEqual({ id: docUncat, title: "Uncategorized Note", count: 1 })
      expect(docFacetMap.has(docTrashed)).toBe(false)

      // GET /v1/search with groupBy=document sorts newest editionPeriod first, undated last
      const getGrouped = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search?q=liquidity&groupBy=document&limit=20", { method: "GET", headers: authHeaders() }),
      )
      expect(getGrouped.status).toBe(200)
      const groupedBody = (await getGrouped.json()) as {
        groups: { documentId: string; publisherName: string | null; seriesName: string | null; editionLabel: string | null; editionPeriod: string | null }[]
      }
      expect(groupedBody.groups.map((g) => g.documentId)).toEqual([docNew, docFallback, docOld, docUncat])
      expect(groupedBody.groups[0]).toMatchObject({
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
      })
      expect(groupedBody.groups[1]).toMatchObject({
        publisherName: "IMF",
        seriesName: "Global Financial Stability Report",
        editionLabel: "Oct 2025 Special",
        editionPeriod: "2025-10-15",
      })
      expect(groupedBody.groups[3]).toMatchObject({
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
      })

      // POST /v1/search with mode=keyword & groupBy=document matches GET
      const postGrouped = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: { ...authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({ q: "liquidity", mode: "keyword", groupBy: "document", limit: 20 }),
        }),
      )
      expect(postGrouped.status).toBe(200)
      const postBody = (await postGrouped.json()) as {
        groups: { documentId: string; editionPeriod: string | null }[]
        facets: { publishers: { id: string; count: number }[] }
      }
      expect(postBody.groups.map((g) => g.documentId)).toEqual([docNew, docFallback, docOld, docUncat])
      expect(postBody.facets.publishers).toHaveLength(2)

      // GET /v1/items with editionFrom/editionTo matches published_date fallback & returns metadata + full facets with limit=1
      const browseRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/items?editionFrom=2025-10-01&editionTo=2025-10-31&limit=1", {
          method: "GET",
          headers: authHeaders(),
        }),
      )
      expect(browseRes.status).toBe(200)
      const browseBody = (await browseRes.json()) as {
        data: { documentId: string; publisherName: string | null; seriesName: string | null; editionLabel: string | null; editionPeriod: string | null }[]
        facets: {
          editions: { period: string; count: number }[]
          publishers: { id: string; name: string; count: number }[]
          documents: { id: string; title: string | null; count: number }[]
        }
      }
      expect(browseBody.data).toHaveLength(1)
      expect(browseBody.data[0]).toMatchObject({
        documentId: docFallback,
        publisherName: "IMF",
        seriesName: "Global Financial Stability Report",
        editionLabel: "Oct 2025 Special",
        editionPeriod: "2025-10-15",
      })
      expect(browseBody.facets.editions).toEqual([{ period: "2025-10-15", count: 1 }])
      expect(browseBody.facets.publishers).toEqual([{ id: pubImf, name: "IMF", count: 1 }])
      expect(browseBody.facets.documents).toEqual([{ id: docFallback, title: "GFSR Oct 2025", count: 1 }])

      await sqlite.writer.write((conn) => {
        conn.prepare("update document set title = null, locator = ? where id = ?").run("uploads/Quarterly Note.pdf", docUncat)
      })
      const range = "editionFrom=2024-01&editionTo=2024-12&includeUndated=true"
      const untitled = await dispatch(new Request(`http://127.0.0.1:3000/v1/items?documentId=${docUncat}`, { headers: authHeaders() }))
      expect.soft(await untitled.json()).toMatchObject({
        data: [{ documentTitle: "Quarterly Note.pdf" }], facets: { documents: [{ title: "Quarterly Note.pdf" }] },
      })
      for (const endpoint of [`search?q=liquidity&mode=keyword&${range}`, `items?${range}`]) {
        const response = await dispatch(new Request(`http://127.0.0.1:3000/v1/${endpoint}`, { headers: authHeaders() }))
        const result = await response.json() as {
          data: { documentId: string; documentTitle: string }[]
          facets: { documents: { id: string; title: string }[] }
        }
        expect(result.data.map((hit) => hit.documentId).toSorted()).toEqual([docOld, docUncat].toSorted())
        expect.soft(result.data).toContainEqual(expect.objectContaining({ documentTitle: "Quarterly Note.pdf" }))
        expect(result.facets.documents).toContainEqual({ id: docUncat, title: "Quarterly Note.pdf", count: 1 })
      }

      // AC-144: GET routes performed 0 gateway calls and 0 catalog writes
      expect(transport.requests.length).toBe(0)
      expect(sqlite.writer.readOnly((d) => (d.prepare("select count(*) as n from audit_event").get() as { n: number }).n)).toBe(auditBefore)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-52: catalog metadata joins and facets on search and browse never leak another workspace's publisher, series or edition", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-routes-ws-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(152))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })

    try {
      const db = new BetterSqlite3(path.join(tmp, "catalog.db"))
      const now = clock.now().toISOString()
      const wsA = prep.defaultWorkspaceId
      const wsB = idGen.next("ws")
      const userId = prep.localUserId

      // Intentionally reuse identical publisher/series/edition IDs across wsA and wsB to catch missing workspace_id join predicates
      const sharedPubId = idGen.next("pub")
      const sharedSerId = idGen.next("pser")
      const sharedEdnId = idGen.next("edn")
      const wsBOnlyPubId = idGen.next("pub")
      const wsBOnlySerId = idGen.next("pser")
      const wsBOnlyEdnId = idGen.next("edn")

      const srcA = idGen.next("src")
      const srcB = idGen.next("src")
      const docACat = idGen.next("doc")
      const docAUncat = idGen.next("doc")
      const docB = idGen.next("doc")
      const dvACat = idGen.next("dv")
      const dvAUncat = idGen.next("dv")
      const dvB = idGen.next("dv")
      const sha1 = "1".repeat(64)
      const sha2 = "2".repeat(64)

      db.transaction(() => {
        db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'ws-b', 'Workspace B', ?)").run(wsB, now)
        db.prepare("insert into audit_prune_mark (workspace_id, before_seq) values (?, 0)").run(wsB)

        // Workspace A
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'a1', ?), (?, ?, 1, 'application/pdf', 'a2', ?)").run(wsA, sha1, now, wsA, sha2, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'UA', '{}', 'active', ?, ?)").run(wsA, srcA, userId, now)
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Alpha Pub', 'alpha')").run(wsA, sharedPubId)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Alpha Series', 'alpha-s')").run(wsA, sharedSerId, sharedPubId)
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date) values (?, ?, ?, 'Alpha Q1', '2025-03')").run(wsA, sharedEdnId, sharedSerId)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_by, created_at) values (?, ?, ?, 'ac.pdf', 'Alpha Cat', ?, ?, ?, ?, ?), (?, ?, ?, 'au.pdf', 'Alpha Uncat', null, null, null, ?, ?)").run(wsA, docACat, srcA, sharedPubId, sharedSerId, sharedEdnId, userId, now, wsA, docAUncat, srcA, userId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?), (?, ?, ?, 1, ?, 1, 1, 'published', 2, ?, ?, ?)").run(wsA, dvACat, docACat, sha1, userId, now, now, wsA, dvAUncat, docAUncat, sha2, userId, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvACat, wsA, docACat)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvAUncat, wsA, docAUncat)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok'), (?, ?, 1, 'ok')").run(wsA, dvACat, wsA, dvAUncat)

        const itmACat = idGen.next("itm")
        const itvACat = idGen.next("itv")
        const itmAUncat = idGen.next("itm")
        const itvAUncat = idGen.next("itv")
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?), (?, ?, ?, 'table', ?)").run(wsA, itmACat, docACat, now, wsA, itmAUncat, docAUncat, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Solvency Ratio Cat', 1, 's', 'solvency ratio cat', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 0, 'table', 'Solvency Ratio Uncat', 1, 's', 'solvency ratio uncat', 'vlm', 'live', ?)").run(wsA, itvACat, itmACat, dvACat, now, wsA, itvAUncat, itmAUncat, dvAUncat, now)

        // Workspace B with overlapping IDs and secret names
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'b1', ?)").run(wsB, sha1, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'UB', '{}', 'active', ?, ?)").run(wsB, srcB, userId, now)
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'SECRET_B_PUB_COLLIDE', 'sb-col'), (?, ?, 'SECRET_B_PUB', 'sb')").run(wsB, sharedPubId, wsB, wsBOnlyPubId)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'SECRET_B_SER_COLLIDE', 'sbs-col'), (?, ?, ?, 'SECRET_B_SER', 'sbs')").run(wsB, sharedSerId, sharedPubId, wsB, wsBOnlySerId, wsBOnlyPubId)
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date) values (?, ?, ?, 'SECRET_B_EDN_COLLIDE', '2026-01'), (?, ?, ?, 'SECRET_B_EDN', '2026-02')").run(wsB, sharedEdnId, sharedSerId, wsB, wsBOnlyEdnId, wsBOnlySerId)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_by, created_at) values (?, ?, ?, 'b.pdf', 'SECRET_B_DOC', ?, ?, ?, ?, ?)").run(wsB, docB, srcB, wsBOnlyPubId, wsBOnlySerId, wsBOnlyEdnId, userId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(wsB, dvB, docB, sha1, userId, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvB, wsB, docB)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsB, dvB)
        const itmB = idGen.next("itm")
        const itvB = idGen.next("itv")
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsB, itmB, docB, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Solvency Ratio Secret', 1, 's', 'solvency ratio secret', 'vlm', 'live', ?)").run(wsB, itvB, itmB, dvB, now)
      })()
      db.close()

      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index missing")
      const scopeA = { workspaceId: wsA, actor: { kind: "user" as const, userId }, requestId: "seed-a" }
      const scopeB = { workspaceId: wsB, actor: { kind: "user" as const, userId }, requestId: "seed-b" }
      await indexSvc.indexKeywordForVersion(scopeA, dvACat)
      await indexSvc.indexKeywordForVersion(scopeA, dvAUncat)
      await indexSvc.indexKeywordForVersion(scopeB, dvB)

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

      const searchRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search?q=solvency&groupBy=document&limit=20", { method: "GET", headers: authHeaders() }),
      )
      expect(searchRes.status).toBe(200)
      const searchText = await searchRes.text()
      expect(searchText).not.toContain("SECRET_B")
      expect(searchText).not.toContain(wsBOnlyPubId)
      expect(searchText).not.toContain(wsBOnlySerId)
      const searchBody = JSON.parse(searchText) as {
        data: { documentId: string; publisherName: string | null; seriesName: string | null; editionLabel: string | null; editionPeriod: string | null }[]
        groups: { documentId: string; publisherName: string | null; seriesName: string | null; editionLabel: string | null; editionPeriod: string | null }[]
        facets: {
          publishers: { id: string; name: string; count: number }[]
          series: { id: string; publisherId: string; name: string; count: number }[]
          editions: { period: string; count: number }[]
        }
      }
      expect(searchBody.data).toHaveLength(2)
      expect(searchBody.groups.map((g) => g.documentId)).toEqual([docACat, docAUncat])
      expect(searchBody.groups[0]).toMatchObject({
        publisherName: "Alpha Pub",
        seriesName: "Alpha Series",
        editionLabel: "Alpha Q1",
        editionPeriod: "2025-03",
      })
      expect(searchBody.groups[1]).toMatchObject({
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
      })
      expect(searchBody.facets.publishers).toEqual([{ id: sharedPubId, name: "Alpha Pub", count: 1 }])
      expect(searchBody.facets.series).toEqual([{ id: sharedSerId, publisherId: sharedPubId, name: "Alpha Series", count: 1 }])
      expect(searchBody.facets.editions).toEqual([{ period: "2025-03", count: 1 }])

      const browseRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/items?limit=20", { method: "GET", headers: authHeaders() }),
      )
      expect(browseRes.status).toBe(200)
      const browseText = await browseRes.text()
      expect(browseText).not.toContain("SECRET_B")
      expect(browseText).not.toContain(wsBOnlyPubId)
      const browseBody = JSON.parse(browseText) as {
        data: { documentId: string; publisherName: string | null; seriesName: string | null; editionLabel: string | null; editionPeriod: string | null }[]
      }
      expect(browseBody.data).toHaveLength(2)
      const uncatBrowse = browseBody.data.find((d) => d.documentId === docAUncat)
      expect(uncatBrowse).toMatchObject({
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
      })
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
