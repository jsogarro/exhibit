import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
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

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}`, ...extra }
}

function snapshotTables(store: SqliteCatalogStore, exclude: ReadonlySet<string> = new Set()): Record<string, unknown[]> {
  return store.writer.readOnly((db) => {
    const tables = db
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
      .all() as { name: string }[]
    const out: Record<string, unknown[]> = {}
    for (const { name } of tables) {
      if (exclude.has(name)) continue
      out[name] = db.prepare(`select * from "${name}"`).all()
    }
    return out
  })
}

function readOptionalBytes(filePath: string): Buffer | null {
  return existsSync(filePath) ? readFileSync(filePath) : null
}

function seedOneIndexedItem(params: {
  readonly dbPath: string
  readonly wsId: Id<"ws">
  readonly userId: Id<"usr">
  readonly idGen: ReturnType<typeof createIdGen>
}) {
  const { dbPath, wsId, userId, idGen } = params
  const db = new BetterSqlite3(dbPath)
  const now = "2026-12-24T12:00:00.000Z"
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const itmId = idGen.next("itm")
  const itvId = idGen.next("itv")
  const sha = "a".repeat(64)
  db.transaction(() => {
    db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k', ?)").run(wsId, sha, now)
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(wsId, srcId, userId, now)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'm.pdf', 'Modes Doc', ?, ?)").run(wsId, docId, srcId, userId, now)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(wsId, dvId, docId, sha, userId, now, now)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itmId, docId, now)
    db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Tier One Capital', 1, 's', 'tier one capital ratio 14.2%', 'vlm', 'live', ?)").run(wsId, itvId, itmId, dvId, now)
  })()
  db.close()
  return { docId, dvId, itmId, itvId }
}

describe("search GET/POST mode contract and read-only audit boundary", () => {
  it("AC-144: a cold GET /v1/search in each mode makes 0 gateway calls and 0 writes; hybrid and semantic on GET are 400 mode_requires_post, and on POST they embed the query", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-modes-144-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(144))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const transport = createFakeGatewayTransport((req) => ({
      kind: "ok",
      payload: { embeddings: [Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))] },
      actualModel: req.model,
      actualProvider: "OpenAI",
      inputTokens: 8,
      outputTokens: 0,
      providerCostUsd: 0.0001,
      latencyMs: 4,
    }))
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: transport,
    })
    const sqlite = container.catalog as SqliteCatalogStore
    const scope = { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user" as const, userId: prep.localUserId }, requestId: "seed" }

    try {
      const { dvId } = seedOneIndexedItem({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, idGen })
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index missing")
      await indexSvc.indexKeywordForVersion(scope, dvId)
      await indexSvc.indexVectorsForVersion(scope, dvId)
      const callsAfterSeed = transport.requests.length

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })

      for (const mode of ["keyword", "hybrid", "semantic"] as const) {
        const beforeCat = JSON.stringify(snapshotTables(sqlite))
        const beforeIdx = readOptionalBytes(path.join(tmp, "index/index.db"))
        const beforeEmb = readOptionalBytes(path.join(tmp, "cache/embeddings.db"))

        const res = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/search?q=capital&mode=${mode}`, {
            method: "GET",
            headers: authHeaders(),
          }),
        )
        const body = (await res.json()) as Record<string, unknown>

        if (mode === "keyword") {
          expect(res.status).toBe(200)
          expect((body.data as unknown[]).length).toBe(1)
        } else {
          expect(res.status).toBe(400)
          expect(body.code).toBe("mode_requires_post")
        }

        // Zero gateway calls and zero writes on every GET mode!
        expect(transport.requests.length).toBe(callsAfterSeed)
        expect(JSON.stringify(snapshotTables(sqlite))).toBe(beforeCat)
        expect(readOptionalBytes(path.join(tmp, "index/index.db"))).toEqual(beforeIdx)
        expect(readOptionalBytes(path.join(tmp, "cache/embeddings.db"))).toEqual(beforeEmb)
      }

      // POST hybrid and semantic DO embed the query
      const postHybrid = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ q: "capital ratio post hybrid", mode: "hybrid" }),
        }),
      )
      expect(postHybrid.status).toBe(200)
      expect(transport.requests.length).toBe(callsAfterSeed + 1)

      const postSemantic = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ q: "capital ratio post semantic", mode: "semantic" }),
        }),
      )
      expect(postSemantic.status).toBe(200)
      expect(transport.requests.length).toBe(callsAfterSeed + 2)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-17: POST /v1/search writes no audit_event and no catalog row other than usage_ledger and settled or released usage_reservation rows", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-modes-17-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(17))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    let shouldFailEmbed = false
    const transport = createFakeGatewayTransport((req) => {
      if (shouldFailEmbed) {
        return { kind: "error", status: 500, message: "simulated embed failure" }
      }
      return {
        kind: "ok",
        payload: { embeddings: [Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))] },
        actualModel: req.model,
        actualProvider: "OpenAI",
        inputTokens: 8,
        outputTokens: 0,
        providerCostUsd: 0.0001,
        latencyMs: 4,
      }
    }, { retryAttempts: 1 })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: transport,
    })
    const sqlite = container.catalog as SqliteCatalogStore
    const scope = { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user" as const, userId: prep.localUserId }, requestId: "seed" }

    try {
      const { dvId } = seedOneIndexedItem({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, idGen })
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index missing")
      await indexSvc.indexKeywordForVersion(scope, dvId)
      await indexSvc.indexVectorsForVersion(scope, dvId)

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })

      const excluded = new Set(["usage_ledger", "usage_reservation"])
      const baselineOther = JSON.stringify(snapshotTables(sqlite, excluded))

      // Case 1: Cold embedding cache -> settled reservation, 1 new ledger row, 0 audit_event
      const ledgerBefore1 = sqlite.writer.readOnly((db) => (db.prepare("select count(*) as n from usage_ledger").get() as { n: number }).n)
      const res1 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ q: "cold query alpha", mode: "hybrid" }),
        }),
      )
      expect(res1.status).toBe(200)
      expect(JSON.stringify(snapshotTables(sqlite, excluded))).toBe(baselineOther)
      const after1 = sqlite.writer.readOnly((db) => ({
        ledger: (db.prepare("select count(*) as n from usage_ledger").get() as { n: number }).n,
        held: (db.prepare("select count(*) as n from usage_reservation where state = 'held'").get() as { n: number }).n,
        settled: (db.prepare("select count(*) as n from usage_reservation where state = 'settled'").get() as { n: number }).n,
        audits: (db.prepare("select count(*) as n from audit_event").get() as { n: number }).n,
      }))
      expect(after1.ledger).toBe(ledgerBefore1 + 1)
      expect(after1.held).toBe(0)
      expect(after1.settled).toBeGreaterThanOrEqual(1)
      expect(after1.audits).toBe(0)

      // Case 2: Identical repeat -> cache hit, no new reservation or ledger row
      const resBefore2 = sqlite.writer.readOnly((db) => (db.prepare("select count(*) as n from usage_reservation").get() as { n: number }).n)
      const res2 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ q: "cold query alpha", mode: "hybrid" }),
        }),
      )
      expect(res2.status).toBe(200)
      expect(JSON.stringify(snapshotTables(sqlite, excluded))).toBe(baselineOther)
      const after2 = sqlite.writer.readOnly((db) => ({
        ledger: (db.prepare("select count(*) as n from usage_ledger").get() as { n: number }).n,
        reservations: (db.prepare("select count(*) as n from usage_reservation").get() as { n: number }).n,
      }))
      expect(after2.ledger).toBe(after1.ledger)
      expect(after2.reservations).toBe(resBefore2)

      // Case 3: Gateway failure -> reservation released, failed ledger row, no cache row, degraded keyword fallback
      shouldFailEmbed = true
      const embDbBefore3 = new BetterSqlite3(path.join(tmp, "cache/embeddings.db"), { readonly: true })
      const embCountBefore3 = (embDbBefore3.prepare("select count(*) as n from embed_cache").get() as { n: number }).n
      embDbBefore3.close()

      const res3 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ q: "failing query beta", mode: "hybrid" }),
        }),
      )
      expect(res3.status).toBe(200)
      const body3 = (await res3.json()) as { meta: { degraded: boolean; degradedReason: string } }
      expect(body3.meta.degraded).toBe(true)
      expect(body3.meta.degradedReason).toBe("semantic_unavailable")
      expect(JSON.stringify(snapshotTables(sqlite, excluded))).toBe(baselineOther)

      const after3 = sqlite.writer.readOnly((db) => ({
        held: (db.prepare("select count(*) as n from usage_reservation where state = 'held'").get() as { n: number }).n,
        released: (db.prepare("select count(*) as n from usage_reservation where state = 'released'").get() as { n: number }).n,
        errLedger: (db.prepare("select count(*) as n from usage_ledger where status = 'error'").get() as { n: number }).n,
      }))
      expect(after3.held).toBe(0)
      expect(after3.released).toBeGreaterThanOrEqual(1)
      expect(after3.errLedger).toBeGreaterThanOrEqual(1)

      const embDbAfter3 = new BetterSqlite3(path.join(tmp, "cache/embeddings.db"), { readonly: true })
      const embCountAfter3 = (embDbAfter3.prepare("select count(*) as n from embed_cache").get() as { n: number }).n
      embDbAfter3.close()
      expect(embCountAfter3).toBe(embCountBefore3)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
