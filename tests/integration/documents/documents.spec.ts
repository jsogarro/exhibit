import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { DEFAULT_RETENTION_PERIODS } from "../../../core/application/retention/sweep"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { seedTrashRestoreCorpus } from "./trash-restore-fixture"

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

const TEST_TOKEN = "c".repeat(64)

describe("integration/documents", () => {
  it("api: GET /v1/documents lists documents with displayState and, for awaiting_start, the estimate; GET /v1/documents/{id} and …/versions return them; PATCH /v1/documents/{id} edits title and locator with If-Match and is audited", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-docs-api-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const otherWsId = container.idGen.next("ws")
      const scopeA = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const scopeB = { workspaceId: otherWsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed-b" }
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 docs-test")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put(scopeA, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })

      const srcId = container.idGen.next("src")
      const docA = container.idGen.next("doc")
      const dvA = container.idGen.next("dv")
      const docWait = container.idGen.next("doc")
      const dvWait = container.idGen.next("dv")
      const upWait = container.idGen.next("up")
      const srcB = container.idGen.next("src")
      const docB = container.idGen.next("doc")

      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown; get: (...a: unknown[]) => unknown } }) => T) => Promise<T>; readOnly: <T>(fn: (db: { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } }) => T) => T } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'ws-other', 'Other', ?)").run(otherWsId, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'a.pdf', 'Doc A', ?)").run(wsId, docA, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, ?, 2, 'published', ?)").run(wsId, dvA, docA, pdfSha, pdfBytes.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvA, wsId, docA)

        // Document awaiting_start with estimate
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'wait.pdf', 'Waiting Doc', ?)").run(wsId, docWait, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, ?, 10, 'received', ?)").run(wsId, dvWait, docWait, pdfSha, pdfBytes.byteLength, now)
        db.prepare(
          `insert into inbox_item (workspace_id, id, source_id, locator, filename, state, document_id, document_version_id, estimate_json, created_at, updated_at)
           values (?, ?, ?, 'wait.pdf', 'wait.pdf', 'needs_approval', ?, ?, ?, ?, ?)`,
        ).run(wsId, upWait, srcId, docWait, dvWait, JSON.stringify({ pages: 10, modelCalls: 12, costMicrosLow: 100000, costMicrosHigh: 3500000 }), now, now)

        // Other workspace document
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'ub', '{}', ?)").run(otherWsId, srcB, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'b.pdf', 'Foreign', ?)").run(otherWsId, docB, srcB, now)
      })
      await container.blobs.put(scopeB, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const listRes = await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: hdrs }))
      expect(listRes.status).toBe(200)
      const listed = (await listRes.json()) as { data: { id: string; displayState: string; estimate?: { costMicrosHigh: number } | null }[] }
      expect(listed.data.map((d) => d.id)).toContain(docA)
      expect(listed.data.map((d) => d.id)).not.toContain(docB)
      const waitRow = listed.data.find((d) => d.id === docWait)
      expect(waitRow?.displayState).toBe("awaiting_start")
      expect(waitRow?.estimate?.costMicrosHigh).toBe(3500000)

      // GET single document + ETag
      const getRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}`, { headers: hdrs }))
      expect(getRes.status).toBe(200)
      const etag = getRes.headers.get("etag")
      expect(etag).toBeTruthy()

      // Foreign workspace -> 404
      const foreignRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docB}`, { headers: hdrs }))
      expect(foreignRes.status).toBe(404)

      // GET versions
      const verRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}/versions`, { headers: hdrs }))
      expect(verRes.status).toBe(200)
      const vers = (await verRes.json()) as { data: { id: string; versionNo: number }[] }
      expect(vers.data.map((v) => v.id)).toEqual([dvA])

      // PATCH without If-Match -> 428; stale If-Match -> 412; valid If-Match -> 200 + audit
      const noMatch = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}`, {
        method: "PATCH",
        headers: { ...hdrs, "content-type": "application/json" },
        body: JSON.stringify({ title: "Edited" }),
      }))
      expect(noMatch.status).toBe(428)

      const badMatch = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}`, {
        method: "PATCH",
        headers: { ...hdrs, "content-type": "application/json", "if-match": "\"wrong\"" },
        body: JSON.stringify({ title: "Edited" }),
      }))
      expect(badMatch.status).toBe(412)

      const patchRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}`, {
        method: "PATCH",
        headers: { ...hdrs, "content-type": "application/json", "if-match": must(etag) },
        body: JSON.stringify({ title: "Edited Title", locator: "renamed/a.pdf" }),
      }))
      expect(patchRes.status).toBe(200)
      const patched = (await patchRes.json()) as { title: string; locator: string }
      expect(patched.title).toBe("Edited Title")
      expect(patched.locator).toBe("renamed/a.pdf")

      const audits = writer.readOnly((db) => db.prepare("select action, target_id from audit_event where action = 'document.update'").all()) as { action: string; target_id: string }[]
      expect(audits.some((a) => a.target_id === docA)).toBe(true)
    } finally {
      await container.close()
    }
  })

  it("api: GET /v1/library?trash=true lists only trashed documents with their purge date, and without it none", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-library-api-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = container.idGen.next("src")
      const liveDoc = container.idGen.next("doc")
      const trashedDoc = container.idGen.next("doc")
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'live.pdf', 'Live', ?, null)").run(wsId, liveDoc, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'trash.pdf', 'Trashed', ?, ?)").run(wsId, trashedDoc, srcId, now, now)
      })

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const liveRes = await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: hdrs }))
      expect(liveRes.status).toBe(200)
      const liveBody = (await liveRes.json()) as { data: { id: string }[] }
      expect(liveBody.data.map((d) => d.id)).toEqual([liveDoc])

      const trashRes = await dispatch(new Request("http://127.0.0.1:3000/v1/library?trash=true", { headers: hdrs }))
      expect(trashRes.status).toBe(200)
      const trashBody = (await trashRes.json()) as { data: { id: string; purgeAt: string | null }[] }
      expect(trashBody.data.map((d) => d.id)).toEqual([trashedDoc])
      expect(trashBody.data[0].purgeAt).toBe("2027-01-23T12:00:00.000Z")
    } finally {
      await container.close()
    }
  })

  it("api: GET /v1/library, GET /v1/documents and GET/PATCH /v1/documents/{id} return publisher/series/edition metadata and live itemCount with null-safe fallbacks", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-docs-meta-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = container.idGen.next("src")
      const pub1 = container.idGen.next("pub")
      const pub2 = container.idGen.next("pub")
      const ser1 = container.idGen.next("pser")
      const ser2 = container.idGen.next("pser")
      const edn1 = container.idGen.next("edn")
      const edn2 = container.idGen.next("edn")

      const docCat = container.idGen.next("doc")
      const docUncat = container.idGen.next("doc")
      const docTrashed = container.idGen.next("doc")

      const dvSup = container.idGen.next("dv")
      const dvPub = container.idGen.next("dv")
      const dvStaged = container.idGen.next("dv")
      const dvTrashPub = container.idGen.next("dv")

      const sha1 = "1".repeat(64)
      const sha2 = "2".repeat(64)
      const sha3 = "3".repeat(64)
      const sha4 = "4".repeat(64)

      const writer = (container.catalog as unknown as {
        readonly writer: {
          write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T>
        }
      }).writer

      await writer.write((db) => {
        const now = clock.now().toISOString()
        for (const [sha, key] of [[sha1, "k1"], [sha2, "k2"], [sha3, "k3"], [sha4, "k4"]] as const) {
          db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', ?, ?)").run(wsId, sha, key, now)
        }
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Federal Reserve', 'fed'), (?, ?, 'ECB', 'ecb')").run(wsId, pub1, wsId, pub2)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Financial Stability Report', 'fsr'), (?, ?, ?, 'Economic Bulletin', 'eb')").run(wsId, ser1, pub1, wsId, ser2, pub2)
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'Nov 2025', '2025-11', '2025-11-15'), (?, ?, ?, 'Dec 2025', null, '2025-12-10')").run(wsId, edn1, ser1, wsId, edn2, ser2)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at, deleted_at) values (?, ?, ?, 'cat.pdf', 'FSR Nov 2025', ?, ?, ?, ?, null)").run(wsId, docCat, srcId, pub1, ser1, edn1, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at, deleted_at) values (?, ?, ?, 'uncat.pdf', 'Unpublished Draft', null, null, null, ?, null)").run(wsId, docUncat, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at, deleted_at) values (?, ?, ?, 'trash.pdf', 'Trashed FSR', ?, ?, ?, ?, ?)").run(wsId, docTrashed, srcId, pub1, ser1, edn1, now, now)

        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, 1, 1, 'superseded', ?), (?, ?, ?, 2, ?, 1, 1, 'published', ?), (?, ?, ?, 3, ?, 1, 1, 'staged', ?)").run(wsId, dvSup, docCat, sha1, now, wsId, dvPub, docCat, sha2, now, wsId, dvStaged, docCat, sha3, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvPub, wsId, docCat)

        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, 1, 1, 'published', ?)").run(wsId, dvTrashPub, docTrashed, sha4, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvTrashPub, wsId, docTrashed)

        for (const dv of [dvSup, dvPub, dvStaged, dvTrashPub]) {
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dv)
        }

        const addItv = (p: { readonly docId: string; readonly dvId: string; readonly ord: number; readonly status: "live" | "superseded" | "staged" }) => {
          const itm = container.idGen.next("itm")
          const itv = container.idGen.next("itv")
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itm, p.docId, now)
          db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, ?, 'chart', 'C', 1, 's', 'c', 'vlm', ?, ?)").run(wsId, itv, itm, p.dvId, p.ord, p.status, now)
        }

        // 2 live on published version + 1 non-live (staged) on published version to prove status='live' check
        addItv({ docId: docCat, dvId: dvPub, ord: 0, status: "live" })
        addItv({ docId: docCat, dvId: dvPub, ord: 1, status: "live" })
        addItv({ docId: docCat, dvId: dvPub, ord: 2, status: "staged" })
        // 3 superseded on old version
        addItv({ docId: docCat, dvId: dvSup, ord: 0, status: "superseded" })
        addItv({ docId: docCat, dvId: dvSup, ord: 1, status: "superseded" })
        addItv({ docId: docCat, dvId: dvSup, ord: 2, status: "superseded" })
        // 1 staged on newer staged version
        addItv({ docId: docCat, dvId: dvStaged, ord: 0, status: "staged" })
        // 1 live on trashed doc
        addItv({ docId: docTrashed, dvId: dvTrashPub, ord: 0, status: "live" })
      })

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      interface DocRow {
        id: string
        publisherName: string | null
        seriesName: string | null
        editionLabel: string | null
        editionPeriod: string | null
        itemCount: number
      }

      // GET /v1/library
      const libRes = await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: hdrs }))
      expect(libRes.status).toBe(200)
      const libBody = (await libRes.json()) as { data: DocRow[] }
      const libCat = libBody.data.find((d) => d.id === docCat)
      const libUncat = libBody.data.find((d) => d.id === docUncat)
      expect(libCat).toMatchObject({
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
        itemCount: 2,
      })
      expect(libUncat).toMatchObject({
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
        itemCount: 0,
      })

      // GET /v1/library?trash=true
      const trashRes = await dispatch(new Request("http://127.0.0.1:3000/v1/library?trash=true", { headers: hdrs }))
      expect(trashRes.status).toBe(200)
      const trashBody = (await trashRes.json()) as { data: DocRow[] }
      expect(trashBody.data).toHaveLength(1)
      expect(trashBody.data[0]).toMatchObject({
        id: docTrashed,
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
        itemCount: 1,
      })

      // GET /v1/documents
      const docsRes = await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: hdrs }))
      expect(docsRes.status).toBe(200)
      const docsBody = (await docsRes.json()) as { data: DocRow[] }
      expect(docsBody.data.find((d) => d.id === docCat)?.itemCount).toBe(2)
      expect(docsBody.data.find((d) => d.id === docUncat)?.itemCount).toBe(0)

      // GET /v1/documents/{id}
      const getRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docCat}`, { headers: hdrs }))
      expect(getRes.status).toBe(200)
      const etag = must(getRes.headers.get("etag"))
      const getBody = (await getRes.json()) as DocRow
      expect(getBody).toMatchObject({
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
        itemCount: 2,
      })

      // PATCH /v1/documents/{id} updating publisherId/seriesId/editionId returns updated names & published_date fallback immediately
      const patchRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${docCat}`, {
          method: "PATCH",
          headers: { ...hdrs, "content-type": "application/json", "if-match": etag },
          body: JSON.stringify({ publisherId: pub2, seriesId: ser2, editionId: edn2 }),
        }),
      )
      expect(patchRes.status).toBe(200)
      const patched = (await patchRes.json()) as DocRow
      expect(patched).toMatchObject({
        publisherName: "ECB",
        seriesName: "Economic Bulletin",
        editionLabel: "Dec 2025",
        editionPeriod: "2025-12-10",
        itemCount: 2,
      })
    } finally {
      await container.close()
    }
  })

  it("api: GET /v1/items/{id} returns documentTitle and catalog metadata with null-safe fallbacks", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-item-detail-meta-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = container.idGen.next("src")
      const pubId = container.idGen.next("pub")
      const serId = container.idGen.next("pser")
      const ednId = container.idGen.next("edn")

      const docCat = container.idGen.next("doc")
      const docUncat = container.idGen.next("doc")
      const dvCatOld = container.idGen.next("dv")
      const dvCatLive = container.idGen.next("dv")
      const dvUncat = container.idGen.next("dv")

      const itmCat = container.idGen.next("itm")
      const itvCatOld = container.idGen.next("itv")
      const itvCatLive = container.idGen.next("itv")
      const itmUncat = container.idGen.next("itm")
      const itvUncat = container.idGen.next("itv")

      const sha1 = "a".repeat(64)
      const sha2 = "b".repeat(64)
      const sha3 = "c".repeat(64)

      const writer = (container.catalog as unknown as {
        readonly writer: {
          write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T>
        }
      }).writer

      await writer.write((db) => {
        const now = clock.now().toISOString()
        for (const [sha, key] of [[sha1, "k1"], [sha2, "k2"], [sha3, "k3"]] as const) {
          db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', ?, ?)").run(wsId, sha, key, now)
        }
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'BIS', 'bis')").run(wsId, pubId)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Quarterly Review', 'qr')").run(wsId, serId, pubId)
        // period_date is null to verify published_date fallback
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'Sep 2025', null, '2025-09-18')").run(wsId, ednId, serId)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'bis.pdf', 'BIS Quarterly Review Sep 2025', ?, ?, ?, ?)").run(wsId, docCat, srcId, pubId, serId, ednId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'raw.pdf', null, null, null, null, ?)").run(wsId, docUncat, srcId, now)

        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, 1, 1, 'superseded', ?), (?, ?, ?, 2, ?, 1, 1, 'published', ?), (?, ?, ?, 1, ?, 1, 1, 'published', ?)").run(wsId, dvCatOld, docCat, sha1, now, wsId, dvCatLive, docCat, sha2, now, wsId, dvUncat, docUncat, sha3, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvCatLive, wsId, docCat)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvUncat, wsId, docUncat)

        for (const dv of [dvCatOld, dvCatLive, dvUncat]) {
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dv)
        }

        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?), (?, ?, ?, 'table', ?)").run(wsId, itmCat, docCat, now, wsId, itmUncat, docUncat, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'FX Swaps Old', 1, 's', 'fx old', 'vlm', 'superseded', ?), (?, ?, ?, ?, 1, 0, 'chart', 'FX Swaps Live', 1, 's', 'fx live', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 0, 'table', 'Untitled Doc Table', 0, 's', 'tbl', 'vlm', 'live', ?)").run(wsId, itvCatOld, itmCat, dvCatOld, now, wsId, itvCatLive, itmCat, dvCatLive, now, wsId, itvUncat, itmUncat, dvUncat, now)
      })

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      interface ItemDetail {
        itemId: string
        itemVersionId: string
        documentTitle: string
        publisherName: string | null
        seriesName: string | null
        editionLabel: string | null
        editionPeriod: string | null
        supersededBy: string | null
      }

      // Live categorized item
      const liveRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmCat}`, { headers: hdrs }))
      expect(liveRes.status).toBe(200)
      const liveBody = (await liveRes.json()) as ItemDetail
      expect(liveBody).toMatchObject({
        itemId: itmCat,
        itemVersionId: itvCatLive,
        documentTitle: "BIS Quarterly Review Sep 2025",
        publisherName: "BIS",
        seriesName: "Quarterly Review",
        editionLabel: "Sep 2025",
        editionPeriod: "2025-09-18",
        supersededBy: null,
      })

      // Superseded ?version= returns the same document metadata
      const oldRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmCat}?version=${itvCatOld}`, { headers: hdrs }))
      expect(oldRes.status).toBe(200)
      const oldBody = (await oldRes.json()) as ItemDetail
      expect(oldBody).toMatchObject({
        itemId: itmCat,
        itemVersionId: itvCatOld,
        documentTitle: "BIS Quarterly Review Sep 2025",
        publisherName: "BIS",
        seriesName: "Quarterly Review",
        editionLabel: "Sep 2025",
        editionPeriod: "2025-09-18",
        supersededBy: itvCatLive,
      })

      // Uncategorized item with null document.title returns "" and four nulls
      const uncatRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmUncat}`, { headers: hdrs }))
      expect(uncatRes.status).toBe(200)
      const uncatBody = (await uncatRes.json()) as ItemDetail
      expect(uncatBody).toMatchObject({
        itemId: itmUncat,
        itemVersionId: itvUncat,
        documentTitle: "",
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
      })
    } finally {
      await container.close()
    }
  })

  it("N4: trash removes search and uncached crop/page/PDF downloads, persists across restart, and restore returns exact versions, citations and crop bytes without re-ingestion", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-n4-trash-restore-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const seeded = await seedTrashRestoreCorpus(dir, clock, { tokenWord: "N4RestoreToken" })
    let container = must(seeded.container)
    const { wsId, docId, dvId, itmId, itvId, astId } = seeded.fixture
    const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }
    const uncachedHdrs = { ...hdrs, "cache-control": "no-cache", pragma: "no-cache" }
    const mkDispatch = () => createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      let dispatch = mkDispatch()

      // 1. Capture exact pre-trash versions, search hits, source targets, citation and binary bytes
      const beforeVersions = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}/versions`, { headers: hdrs }))).json()) as { data: unknown[] }
      const beforeCitation = await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/citation`, { headers: hdrs }))).json()
      const beforeSource = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/source`, { headers: hdrs }))).json()) as {
        cropUrl: string; pageUrl: string; pdfUrl: string; itemVersionId: string; documentVersionId: string; pageNo: number
      }
      expect(beforeSource.cropUrl).toBe(`/v1/items/${itmId}/crop`)
      expect(beforeSource.pageUrl).toBe(`/v1/assets/${astId}`)
      expect(beforeSource.pdfUrl).toBe(`/v1/documents/${docId}/versions/${dvId}/pdf`)

      const beforeCropBytes = Buffer.from(await (await dispatch(new Request(`http://127.0.0.1:3000${beforeSource.cropUrl}`, { headers: uncachedHdrs }))).arrayBuffer())
      const beforePageBytes = Buffer.from(await (await dispatch(new Request(`http://127.0.0.1:3000${beforeSource.pageUrl}`, { headers: uncachedHdrs }))).arrayBuffer())
      const beforePdfBytes = Buffer.from(await (await dispatch(new Request(`http://127.0.0.1:3000${beforeSource.pdfUrl}`, { headers: uncachedHdrs }))).arrayBuffer())
      expect(Buffer.compare(beforeCropBytes, seeded.fixture.cropBytes)).toBe(0)
      expect(Buffer.compare(beforePageBytes, seeded.fixture.pageBytes)).toBe(0)
      expect(Buffer.compare(beforePdfBytes, seeded.fixture.pdfBytes)).toBe(0)

      const beforeSearch = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=N4RestoreToken&mode=keyword", { headers: hdrs }))).json()) as {
        data: { itemId: string; itemVersionId: string; documentVersionId: string }[]
      }
      expect(beforeSearch.data.map((h) => h.itemVersionId)).toEqual([itvId])

      // 2. Trash document (never purge) -> absent from active library, search, browse, and all uncached downloads denied with no content
      const delRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}`, { method: "DELETE", headers: hdrs }))
      expect(delRes.status).toBe(202)
      const delBody = (await delRes.json()) as { deletedAt: string; purgeAt: string; purgeJobId: string | null }
      expect(delBody.purgeJobId).toBeNull()

      const deniedUrls = [
        beforeSource.cropUrl,
        `${beforeSource.cropUrl}?download=true`,
        `/v1/items/${itmId}/export?format=csv`,
        `/v1/items/${itmId}/export?format=png`,
        beforeSource.pageUrl,
        beforeSource.pdfUrl,
        `/v1/items/${itmId}/source`,
        `/v1/items/${itmId}/citation`,
      ]
      const assertDeniedUncached = async () => {
        expect(((await (await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: hdrs }))).json()) as { data: unknown[] }).data).toEqual([])
        const trashedList = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/library?trash=true", { headers: hdrs }))).json()) as { data: { id: string; deletedAt: string; purgeAt: string }[] }
        expect(trashedList.data).toHaveLength(1)
        expect(trashedList.data[0]).toMatchObject({ id: docId, deletedAt: delBody.deletedAt, purgeAt: delBody.purgeAt })
        expect(((await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=N4RestoreToken&mode=keyword", { headers: hdrs }))).json()) as { data: unknown[] }).data).toEqual([])
        expect(((await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items?documentId=${docId}`, { headers: hdrs }))).json()) as { data: unknown[] }).data).toEqual([])
        for (const u of deniedUrls) {
          const res = await dispatch(new Request(`http://127.0.0.1:3000${u}`, { headers: uncachedHdrs }))
          expect(res.status, `trashed ${u}`).toBe(404)
          expect(res.headers.get("content-type") ?? "").toContain("application/problem+json")
          const buf = Buffer.from(await res.arrayBuffer())
          expect(buf.includes(Buffer.from("%PDF-"))).toBe(false)
          expect(buf.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(false)
        }
      }
      await assertDeniedUncached()

      // 3. Restart while trashed -> trash list, search absence, and uncached denials persist
      await container.close()
      container = compose(config, { clock, role: "worker" })
      dispatch = mkDispatch()
      await assertDeniedUncached()

      // 4. Restore within window -> returns exact versions, citations, crop/page/PDF bytes and search visibility without re-ingestion
      nowMs += 5 * 86_400_000
      const restoreRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}:restore`, { method: "POST", headers: hdrs }))
      expect(restoreRes.status).toBe(200)
      const restoreBody = (await restoreRes.json()) as { documentId: string; publishedVersionId: string; enqueuedJobIds: string[] }
      expect(restoreBody.documentId).toBe(docId)
      expect(restoreBody.publishedVersionId).toBe(dvId)
      expect(restoreBody.enqueuedJobIds.length).toBeGreaterThanOrEqual(1)

      const reader = (container.catalog as unknown as { readonly writer: { readOnly: <T>(fn: (db: { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } }) => T) => T } }).writer
      const queuedJobs = reader.readOnly((db) => db.prepare("select type from job where workspace_id = ?").all(wsId)) as { type: string }[]
      expect(queuedJobs.some((j) => j.type.startsWith("ingest."))).toBe(false)
      expect(queuedJobs.some((j) => j.type === "deletion.purge")).toBe(false)
      expect(queuedJobs.some((j) => j.type === "index.keyword")).toBe(true)

      await must(container.services.index).indexKeywordForVersion(
        { workspaceId: wsId, actor: { kind: "system", component: "worker" }, requestId: "n4-restore-idx" },
        dvId,
        { vectorPending: false },
      )

      const assertRestoredIdentity = async () => {
        expect(((await (await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: hdrs }))).json()) as { data: { id: string }[] }).data.map((d) => d.id)).toEqual([docId])
        expect(((await (await dispatch(new Request("http://127.0.0.1:3000/v1/library?trash=true", { headers: hdrs }))).json()) as { data: unknown[] }).data).toEqual([])
        expect(await (await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}/versions`, { headers: hdrs }))).json()).toEqual(beforeVersions)
        expect(await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/citation`, { headers: hdrs }))).json()).toEqual(beforeCitation)
        expect(await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/source`, { headers: hdrs }))).json()).toEqual(beforeSource)
        const afterCrop = Buffer.from(await (await dispatch(new Request(`http://127.0.0.1:3000${beforeSource.cropUrl}`, { headers: uncachedHdrs }))).arrayBuffer())
        const afterPage = Buffer.from(await (await dispatch(new Request(`http://127.0.0.1:3000${beforeSource.pageUrl}`, { headers: uncachedHdrs }))).arrayBuffer())
        const afterPdf = Buffer.from(await (await dispatch(new Request(`http://127.0.0.1:3000${beforeSource.pdfUrl}`, { headers: uncachedHdrs }))).arrayBuffer())
        expect(Buffer.compare(afterCrop, beforeCropBytes)).toBe(0)
        expect(Buffer.compare(afterPage, beforePageBytes)).toBe(0)
        expect(Buffer.compare(afterPdf, beforePdfBytes)).toBe(0)
        const afterSearch = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=N4RestoreToken&mode=keyword", { headers: hdrs }))).json()) as {
          data: { itemId: string; itemVersionId: string; documentVersionId: string }[]
        }
        expect(afterSearch.data.map((h) => ({ itemId: h.itemId, itemVersionId: h.itemVersionId, documentVersionId: h.documentVersionId }))).toEqual([
          { itemId: itmId, itemVersionId: itvId, documentVersionId: dvId },
        ])
      }
      await assertRestoredIdentity()

      // 5. Restart after restore -> restored document, versions, citations, crop bytes and search persist
      await container.close()
      container = compose(config, { clock, role: "worker" })
      dispatch = mkDispatch()
      await assertRestoredIdentity()
    } finally {
      await container.close()
    }
  })

  it("N4: expired trash window with fake clock and purge scheduler disabled returns HTTP 409, keeps trash record unchanged, executes zero purge jobs and preserves normal retention policy", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-n4-expired-window-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const seeded = await seedTrashRestoreCorpus(dir, clock, { tokenWord: "N4ExpiredToken" })
    const container = must(seeded.container)
    const { wsId, docId } = seeded.fixture

    try {
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const delRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}`, { method: "DELETE", headers: hdrs }))
      expect(delRes.status).toBe(202)
      const beforeTrash = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/library?trash=true", { headers: hdrs }))).json()) as { data: unknown[] }
      expect(beforeTrash.data).toHaveLength(1)

      // Advance fake clock past normal 30-day retention with purge scheduler disabled
      expect(config.CS_TRASH_DAYS).toBe(30)
      expect(DEFAULT_RETENTION_PERIODS.trashDays).toBe(30)
      nowMs += 31 * 86_400_000

      const expiredRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}:restore`, { method: "POST", headers: hdrs }))
      expect(expiredRes.status).toBe(409)
      const problem = (await expiredRes.json()) as { code: string; title: string; detail: string }
      expect(problem).toMatchObject({
        code: "conflict",
        title: "Cannot restore document",
        detail: "Trash window has expired",
      })

      // Unchanged trash record, still absent from active library, zero purge jobs or tombstones
      const afterTrash = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/library?trash=true", { headers: hdrs }))).json()) as { data: unknown[] }
      expect(afterTrash).toEqual(beforeTrash)
      expect(((await (await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: hdrs }))).json()) as { data: unknown[] }).data).toEqual([])

      const reader = (container.catalog as unknown as { readonly writer: { readOnly: <T>(fn: (db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } }) => T) => T } }).writer
      const purgeJobs = reader.readOnly((db) => db.prepare("select count(*) as n from job where workspace_id = ? and type = 'deletion.purge'").get(wsId)) as { n: number }
      const tombstones = reader.readOnly((db) => db.prepare("select count(*) as n from tombstone where workspace_id = ?").get(wsId)) as { n: number }
      expect(purgeJobs.n).toBe(0)
      expect(tombstones.n).toBe(0)
    } finally {
      await container.close()
    }
  })
})
