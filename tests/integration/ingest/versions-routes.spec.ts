import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import {
  authHeaders,
  createFastDeterministicPdfProcessor,
  createSimpleStage1Transport,
  drainWorkerJobs,
  generateDistinctPagesPdf,
  makeStage1OkOutcome,
  sha256Hex,
  TEST_TOKEN,
  uploadPdfViaHttp,
} from "./helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("ingest/versions-routes", () => {
  it("api: POST …/versions/{vid}/retry with pages [47] re-extracts only page 47; …/cancel stops the version's job; a needs_review version is re-approved with a new budget", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ver-routes-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pageTexts = Array.from({ length: 50 }, (_, i) => `Version Route Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    let gatewayCalls = 0
    const transport = createSimpleStage1Transport(() => {
      gatewayCalls += 1
      return makeStage1OkOutcome(
        [
          {
            kind: "chart",
            title: `Chart ${String(gatewayCalls)}`,
            title_printed: true,
            summary: "Summary",
            key_figures: ["1%"],
            box_2d: [100, 100, 400, 700],
          },
        ],
        { costUsd: 0.001 },
      )
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20" }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })
    const dispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      port: "3000",
      container,
      getLocalToken: () => TEST_TOKEN,
    })

    try {
      // 1. Ingest a 50-page PDF, then POST /retry with { pages: [47] } -> exactly 1 gateway call
      await uploadPdfViaHttp({
        container,
        filename: "fifty.pdf",
        bytes: pdf,
        idempotencyKey: "vroutes-50p-0000001",
      })
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(50)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db.prepare("select id, document_id from document_version limit 1").get() as {
        id: string
        document_id: string
      }
      db.close()

      gatewayCalls = 0
      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "vroutes-retry-47-001",
          }),
          body: JSON.stringify({ pages: [47] }),
        }),
      )
      expect(retryRes.status).toBe(202)
      // Idempotent replay
      const retryReplay = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "vroutes-retry-47-001",
          }),
          body: JSON.stringify({ pages: [47] }),
        }),
      )
      expect(retryReplay.headers.get("idempotent-replayed")).toBe("true")

      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(1)

      // 2. Another workspace's version is 404
      const otherWsId = container.idGen.next("ws")
      const otherSrcId = container.idGen.next("src")
      const otherDocId = container.idGen.next("doc")
      const otherDvId = container.idGen.next("dv")
      const otherSha = "9".repeat(64)
      const nowIso = clock.now().toISOString()
      const dbWrite = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        dbWrite.prepare("insert into workspace (id, slug, name, created_at) values (?, 'other', 'Other', ?)").run(otherWsId, nowIso)
        dbWrite.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(otherWsId, otherSrcId, nowIso)
        dbWrite.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'blobs/o/9', ?)").run(otherWsId, otherSha, nowIso)
        dbWrite.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, 'o.pdf', ?)").run(otherWsId, otherDocId, otherSrcId, nowIso)
        dbWrite.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, 10, 'staged', ?)").run(otherWsId, otherDvId, otherDocId, otherSha, nowIso)
      } finally {
        dbWrite.close()
      }
      const crossWsRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${otherDocId}/versions/${otherDvId}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ pages: [1] }),
        }),
      )
      expect(crossWsRes.status).toBe(404)

      // 3. POST /cancel stops the version's queued/running job and is idempotent
      const pdf2 = generateDistinctPagesPdf(["Cancel Route Page 1"])
      pageMap.set(sha256Hex(pdf2), ["Cancel Route Page 1"])
      await uploadPdfViaHttp({
        container,
        filename: "cancel-me.pdf",
        bytes: pdf2,
        idempotencyKey: "cancel-0000000001",
      })
      // Run just preflight so ingest.extract_version is queued
      await drainWorkerJobs(container, 1)
      const dbC = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvCancel = dbC
        .prepare("select id, document_id from document_version where pdf_sha256 = ?")
        .get(sha256Hex(pdf2)) as { id: string; document_id: string }
      dbC.close()

      const cancelRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dvCancel.document_id}/versions/${dvCancel.id}/cancel`, {
          method: "POST",
          headers: authHeaders(),
        }),
      )
      expect(cancelRes.status).toBe(200)
      gatewayCalls = 0
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(0)

      // 4. needs_review version re-approved with a new budget via POST /reapprove
      const dbNR = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        dbNR
          .prepare(
            "update document_version set state = 'staged', publish_blockers_json = ? where workspace_id = ? and id = ?",
          )
          .run(JSON.stringify([{ code: "budget_exceeded", message: "Budget exceeded" }]), prep.defaultWorkspaceId, dvCancel.id)
      } finally {
        dbNR.close()
      }

      const reapproveRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dvCancel.document_id}/versions/${dvCancel.id}/reapprove`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ budgetMicros: 500_000 }),
        }),
      )
      expect(reapproveRes.status).toBe(202)
      const reBody = (await reapproveRes.json()) as { budgetMicros: number; state: string }
      expect(reBody.budgetMicros).toBe(500_000)
      expect(reBody.state).toBe("queued")
    } finally {
      await container.close()
    }
  })
})
