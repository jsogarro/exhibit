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
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"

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

function extractEmbedInputs(payload: { readonly kind: string; readonly input?: string | readonly string[] }): readonly string[] {
  if (payload.kind !== "embeddings" || payload.input === undefined) return []
  return typeof payload.input === "string" ? [payload.input] : payload.input
}

function seedTwoDocs(params: {
  readonly dbPath: string
  readonly wsId: Id<"ws">
  readonly userId: Id<"usr">
  readonly idGen: ReturnType<typeof createIdGen>
}) {
  const { dbPath, wsId, userId, idGen } = params
  const db = new BetterSqlite3(dbPath)
  const now = "2026-12-24T12:00:00.000Z"
  const srcId = idGen.next("src")
  const doc1 = idGen.next("doc")
  const doc2 = idGen.next("doc")
  const dv1 = idGen.next("dv")
  const dv2 = idGen.next("dv")
  const itm1 = idGen.next("itm")
  const itm2 = idGen.next("itm")
  const itv1 = idGen.next("itv")
  const itv2 = idGen.next("itv")
  const sha1 = "1".repeat(64)
  const sha2 = "2".repeat(64)

  db.transaction(() => {
    db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k1', ?), (?, ?, 1, 'application/pdf', 'k2', ?)").run(wsId, sha1, now, wsId, sha2, now)
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(wsId, srcId, userId, now)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'd1.pdf', 'Good Doc', ?, ?), (?, ?, ?, 'd2.pdf', 'Bad Embed Doc', ?, ?)").run(wsId, doc1, srcId, userId, now, wsId, doc2, srcId, userId, now)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?), (?, ?, ?, 1, ?, 1, 1, 'published', 2, ?, ?, ?)").run(wsId, dv1, doc1, sha1, userId, now, now, wsId, dv2, doc2, sha2, userId, now, now)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv1, wsId, doc1)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv2, wsId, doc2)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok'), (?, ?, 1, 'ok')").run(wsId, dv1, wsId, dv2)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?), (?, ?, ?, 'chart', ?)").run(wsId, itm1, doc1, now, wsId, itm2, doc2, now)
    db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Good Liquidity Chart', 1, 's', 'liquidity stress ratio good', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 0, 'chart', 'Failing Embed Liquidity', 1, 's', 'liquidity stress ratio failing_embed', 'vlm', 'live', ?)").run(wsId, itv1, itm1, dv1, now, wsId, itv2, itm2, dv2, now)
  })()
  db.close()
  return { doc1, doc2, dv1, dv2, itv1, itv2 }
}

describe("per-document embedding degradation and image stage isolation", () => {
  it("AC-41: when one document's embedding fails its keyword hits still appear flagged, others keep the vector arm, and meta.coverage reports it", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-degrade-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(41))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const transport = createFakeGatewayTransport((req) => {
      const inputs = extractEmbedInputs(req.payload)
      if (inputs.some((t) => t.includes("failing_embed"))) {
        return { kind: "error", status: 500, message: "embedding provider failed" }
      }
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
    }, { retryAttempts: 1 })

    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: transport,
    })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-deg-1",
    }
    const principal = {
      kind: "user" as const,
      userId: prep.localUserId,
      workspaceId: prep.defaultWorkspaceId,
      role: "owner" as const,
      via: "local" as const,
    }

    try {
      const ids = seedTwoDocs({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, idGen })
      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("index/search missing")
      await indexSvc.indexKeywordForVersion(scope, ids.dv1)
      await indexSvc.indexKeywordForVersion(scope, ids.dv2)

      // Vector indexing succeeds for dv1, fails for dv2
      const v1Res = await indexSvc.indexVectorsForVersion(scope, ids.dv1)
      expect(v1Res.vectorState).toBe("ready")
      const v2Res = await indexSvc.indexVectorsForVersion(scope, ids.dv2)
      expect(v2Res.vectorState).toBe("failed")

      // Hybrid search returns BOTH: dv1 with vector arm, dv2 flagged keyword_only, and coverage {keywordReady:2, vectorReady:1, total:2}
      const res = await searchSvc.search(
        principal,
        { q: "liquidity stress ratio", mode: "hybrid", limit: 10 },
        { requestId: "req-hybrid-deg" },
      )
      expect(res.meta.coverage).toEqual({ keywordReady: 2, vectorReady: 1, total: 2 })
      const hit1 = res.data.find((h) => h.itemVersionId === ids.itv1)
      const hit2 = res.data.find((h) => h.itemVersionId === ids.itv2)
      expect(hit1).toBeDefined()
      expect(hit1?.indexState).toBe("ready")
      expect(hit2).toBeDefined()
      expect(hit2?.indexState).toBe("keyword_only")
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-41: image embedding is off by default and a failing image stage never changes keyword or vector readiness", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-img-off-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(42))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const cfg = loadConfig({ CS_DATA_ROOT: tmp }).config
    expect(cfg.CS_INDEX_IMAGES).toBe(false)

    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "embed.image") {
        return { kind: "error", status: 500, message: "image embed unavailable" }
      }
      const inputs = extractEmbedInputs(req.payload)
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
    }, { retryAttempts: 1 })

    const container = compose(cfg, { clock, idGen, role: "worker", gatewayTransport: transport })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-img-off",
    }

    try {
      const ids = seedTwoDocs({ dbPath: path.join(tmp, "catalog.db"), wsId: prep.defaultWorkspaceId, userId: prep.localUserId, idGen })
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index missing")
      await indexSvc.indexKeywordForVersion(scope, ids.dv1)
      await indexSvc.indexVectorsForVersion(scope, ids.dv1)

      // Default: image indexing is disabled and makes 0 calls
      const beforeCalls = transport.requests.length
      const disabledRes = await indexSvc.indexImagesForVersion(scope, ids.dv1)
      expect(disabledRes.imageState).toBe("disabled")
      expect(transport.requests.length).toBe(beforeCalls)

      // Even when forced enabled and failing, keyword_state and vector_state remain ready!
      const failedRes = await indexSvc.indexImagesForVersion(scope, ids.dv1, { forceEnabled: true })
      expect(failedRes.imageState).toBe("failed")

      const sqlite = container.catalog as SqliteCatalogStore
      const row = sqlite.writer.readOnly((db) =>
        db.prepare("select keyword_state, vector_state, image_state from index_state where workspace_id = ? and document_version_id = ?").get(
          prep.defaultWorkspaceId,
          ids.dv1,
        ) as { keyword_state: string; vector_state: string; image_state: string },
      )
      expect(row).toEqual({ keyword_state: "ready", vector_state: "ready", image_state: "failed" })
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
