import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { CatalogWriter } from "../../../core/adapters/catalog-sqlite/writer"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { refreshLiveRetrySearchIndex } from "../../../core/application/ingest/live-retry-index"
import type { JobState } from "../../../core/application/ports/jobs"
import type { LeaseStore } from "../../../core/application/ports/lease"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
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

interface JobListRow {
  readonly id: string
  readonly type: string
  readonly state: string
  readonly progress: { readonly documentId?: string; readonly versionId?: string } | null
}

describe("ingest/closeout-blocker-searchable-tracking", () => {
  it("attaches documentId and versionId progress metadata to index.vectors on publish, live retry, and restore so UI tracks searchable -> ready", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blocker-b2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Searchable Tracking Page"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Searchable Tracking Page"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        { kind: "chart", title: "Searchable Chart", title_printed: true, summary: "Summary", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ]),
    )

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "searchable-track.pdf", bytes: pdf, idempotencyKey: "b2-searchable-000001" })
      expect(up.status).toBe(202)
      // Run preflight (1) + extract_version (2) + publish_version (3), leaving index.vectors queued
      await drainWorkerJobs(container, 3)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db.close()

      const docsWhilePending = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        data: { id: string; displayState: string }[]
      }).data
      expect(docsWhilePending.find((d) => d.id === dv.document_id)?.displayState).toBe("searchable")

      const jobsAfterPublish = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/jobs?limit=50", { headers: authHeaders() }))).json()) as {
        data: JobListRow[]
      }).data
      const publishVecJob = jobsAfterPublish.find((j) => j.type === "index.vectors" && j.state === "queued")
      expect(publishVecJob?.progress).toEqual({ documentId: dv.document_id, versionId: dv.id })

      await drainWorkerJobs(container)

      // Live Re-read -> enqueues index.vectors with documentId + versionId progress
      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      await drainWorkerJobs(container, 1)

      const jobsAfterRetry = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/jobs?limit=50", { headers: authHeaders() }))).json()) as {
        data: JobListRow[]
      }).data
      const retryVecJob = jobsAfterRetry.find((j) => j.type === "index.vectors" && j.state === "queued")
      expect(retryVecJob?.progress).toEqual({ documentId: dv.document_id, versionId: dv.id })

      await drainWorkerJobs(container)

      // Trash and restore -> enqueues index.keyword + index.vectors with documentId + versionId progress
      const trashRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}`, {
          method: "DELETE",
          headers: authHeaders(),
        }),
      )
      expect(trashRes.status).toBe(202)
      const restoreRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}:restore`, {
          method: "POST",
          headers: authHeaders(),
        }),
      )
      expect(restoreRes.status).toBe(200)

      const jobsAfterRestore = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/jobs?limit=50", { headers: authHeaders() }))).json()) as {
        data: JobListRow[]
      }).data
      const restoreKwJob = jobsAfterRestore.find((j) => j.type === "index.keyword" && j.state === "queued")
      const restoreVecJob = jobsAfterRestore.find((j) => j.type === "index.vectors" && j.state === "queued")
      expect(restoreKwJob?.progress).toEqual({ documentId: dv.document_id, versionId: dv.id })
      expect(restoreVecJob?.progress).toEqual({ documentId: dv.document_id, versionId: dv.id })
    } finally {
      await container.close()
    }
  })

  it("enqueues fresh index.vectors on automatic retry attempt 2 of the same job ID after attempt 1 vectors completed during backoff, without duplicating within an attempt", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blocker-b3-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-31T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const prep = await prepareDataRoot(dir, { clock })

    const pages = ["RetryVec Page One", "RetryVec Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const titles = [
      "InitVecP1",
      "InitVecP2",
      "Attempt1VecP1",
      "Attempt1VecP2",
      "Attempt2VecP1",
      "Attempt2VecP2",
    ]
    const transport = createSimpleStage1Transport(() => {
      const title = titles[callNo] ?? "Attempt2VecP2"
      callNo += 1
      return makeStage1OkOutcome([
        { kind: "chart", title, title_printed: true, summary: "Vector retry attempt test", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "retry-vec-attempts.pdf", bytes: pdf, idempotencyKey: "b3-retry-vec-0000001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"))
      const dv = db1.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db1.exec(
        `create trigger fail_attempt1_p2
         before insert on item_version
         when new.page_no = 2 and new.title = 'Attempt1VecP2'
         begin
           select raise(abort, 'transient_attempt1_p2_failure');
         end;`,
      )
      db1.close()

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      const { jobId: retryJobId } = (await retryRes.json()) as { jobId: string }

      // Attempt 1 of retryJobId: page 1 commits & schedules index.vectors, page 2 throws -> retryJobId requeued with backoff
      await drainWorkerJobs(container, 1)

      const dbAfterA1 = new BetterSqlite3(path.join(dir, "catalog.db"))
      const retryAfterA1 = dbAfterA1.prepare("select state, attempts, run_after from job where id = ?").get(retryJobId) as {
        state: string
        attempts: number
        run_after: string
      }
      dbAfterA1.exec("drop trigger fail_attempt1_p2;")
      dbAfterA1.close()
      expect(retryAfterA1.state).toBe("queued")
      expect(retryAfterA1.attempts).toBe(1)

      // During retryJobId's backoff window, complete Attempt 1's index.vectors job
      await drainWorkerJobs(container)

      const dbMid = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const a1VecJobs = dbMid
        .prepare("select id, state, idempotency_key from job where type = 'index.vectors' and idempotency_key like ?")
        .all(`index.vectors:${dv.id}:retry:${retryJobId}%`) as { id: string; state: string; idempotency_key: string }[]
      const retryStillWaiting = dbMid.prepare("select state, attempts from job where id = ?").get(retryJobId) as { state: string; attempts: number }
      dbMid.close()
      expect(a1VecJobs).toHaveLength(1)
      expect(a1VecJobs[0].state).toBe("succeeded")
      expect(retryStillWaiting).toEqual({ state: "queued", attempts: 1 })

      // Advance clock past retryJobId's backoff -> SAME job ID runs Attempt 2 and succeeds
      nowMs = Date.parse(retryAfterA1.run_after) + 1_000
      await drainWorkerJobs(container)

      const dbEnd = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const retryEnd = dbEnd.prepare("select state, attempts from job where id = ?").get(retryJobId) as { state: string; attempts: number }
      const retryVecJobs = dbEnd
        .prepare("select id, state, idempotency_key from job where type = 'index.vectors' and idempotency_key like ? order by created_at asc, id asc")
        .all(`index.vectors:${dv.id}:retry:${retryJobId}%`) as { id: string; state: string; idempotency_key: string }[]
      const idxState = dbEnd
        .prepare("select keyword_state, vector_state from index_state where document_version_id = ? order by generation desc limit 1")
        .get(dv.id) as { keyword_state: string; vector_state: string }
      const liveItems = dbEnd
        .prepare("select id, title from item_version where document_version_id = ? and status = 'live' order by page_no asc")
        .all(dv.id) as { id: string; title: string }[]
      dbEnd.close()

      expect(retryEnd).toEqual({ state: "succeeded", attempts: 2 })
      expect(retryVecJobs).toHaveLength(2)
      expect(retryVecJobs.every((j) => j.state === "succeeded")).toBe(true)
      expect(idxState).toEqual({ keyword_state: "ready", vector_state: "ready" })
      expect(liveItems.map((i) => i.title)).toEqual(["Attempt2VecP1", "Attempt2VecP2"])

      const docsEnd = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        data: { id: string; displayState: string }[]
      }).data
      expect(docsEnd.find((d) => d.id === dv.document_id)?.displayState).toBe("ready")

      // Vector index contains ONLY Attempt 2's current live item versions (no stale vectors)
      const unitVec = new Float32Array(256)
      unitVec[0] = 1
      const vecHits = await container.searchIndex.queryVector({
        arm: "vector",
        vector: unitVec,
        filter: { workspaceId: prep.defaultWorkspaceId },
        limit: 10,
      })
      expect(vecHits.candidates.map((c) => c.docId).toSorted()).toEqual(liveItems.map((i) => i.id).toSorted())

      // Re-enqueuing with Attempt 2's same key within the same attempt deduplicates (no duplicate job)
      const dupCheck = await container.jobs.enqueue(
        { workspaceId: prep.defaultWorkspaceId, actor: { kind: "system", component: "worker" }, requestId: retryJobId },
        {
          type: "index.vectors",
          priority: 15,
          idempotencyKey: retryVecJobs[1].idempotency_key,
          payloadJson: JSON.stringify({ documentId: dv.document_id, documentVersionId: dv.id }),
          progressJson: JSON.stringify({ documentId: dv.document_id, versionId: dv.id }),
        },
      )
      expect(dupCheck.created).toBe(false)
      expect(dupCheck.job.id).toBe(retryVecJobs[1].id)
    } finally {
      await container.close()
    }
  })

  it("re-schedules fresh index.vectors after AC-14 blobs_lease_timeout decrements and reuses attempt counter, with correct live vectors and Ready state", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blocker-b3-lease-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-31T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const prep = await prepareDataRoot(dir, { clock })

    const pages = ["LeaseRetry Page One", "LeaseRetry Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const titles = [
      "LeaseInitP1",
      "LeaseInitP2",
      "LeaseRun1P1",
      "LeaseRun1P2",
      "LeaseRun2P1",
      "LeaseRun2P2",
    ]
    const transport = createSimpleStage1Transport(() => {
      const title = titles[callNo] ?? "LeaseRun2P2"
      callNo += 1
      return makeStage1OkOutcome([
        { kind: "chart", title, title_printed: true, summary: "AC-14 lease timeout retry test", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    // Initial publish with default SQLite leases
    const initContainer = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    let dv: { id: string; document_id: string }
    try {
      const up = await uploadPdfViaHttp({ container: initContainer, filename: "lease-timeout-retry.pdf", bytes: pdf, idempotencyKey: "b3-lease-0000001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(initContainer)
      const dbInit = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      dv = dbInit.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      dbInit.close()
    } finally {
      await initContainer.close()
    }

    // Reopen worker with a SQLite-backed lease store that allows Run 1's page-batch blobs commit,
    // then times out the manifest finalize blobs lease acquire (stage1-commit.ts:256) via real BlobsLeaseTimeoutError.
    const leaseWriter = new CatalogWriter({ dbPath: path.join(dir, "catalog.db"), role: "worker" })
    const realLeases = createSqliteLeaseStore({ writer: leaseWriter, clock })
    let blobsAcquireCount = 0
    let failManifestLease = true
    const leaseOverride: LeaseStore = {
      acquire: (name, ownerId, ttlMs) => {
        if (name === "blobs") {
          blobsAcquireCount += 1
          if (failManifestLease && blobsAcquireCount >= 2) {
            nowMs += 10
            return Promise.resolve(null)
          }
        }
        return realLeases.acquire(name, ownerId, ttlMs)
      },
      renew: (...args) => realLeases.renew(...args),
      release: (...args) => realLeases.release(...args),
    }

    const container = compose(
      loadConfig({
        CS_DATA_ROOT: dir,
        CS_INGEST_AUTO_APPROVE_USD: "20",
        CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1",
        CS_BLOBS_LEASE_WAIT_MS: "1",
      }).config,
      { clock, role: "worker", leases: leaseOverride, pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      const { jobId: retryJobId } = (await retryRes.json()) as { jobId: string }

      // Run 1: commits LeaseRun1P1 & LeaseRun1P2, then hits real blobs_lease_timeout at manifest finalize.
      // AC-14 requeues retryJobId with attempts decremented back to 0 while finally still schedules index.vectors.
      await drainWorkerJobs(container, 1)

      const dbAfterTimeout = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const retryAfterTimeout = dbAfterTimeout
        .prepare("select state, attempts, error_json from job where id = ?")
        .get(retryJobId) as { state: string; attempts: number; error_json: string }
      dbAfterTimeout.close()
      expect(retryAfterTimeout.state).toBe("queued")
      expect(retryAfterTimeout.attempts).toBe(0)
      expect(JSON.parse(retryAfterTimeout.error_json) as { code: string }).toMatchObject({ code: "blobs_lease_timeout" })

      // Complete Run 1's index.vectors job before retryJobId is reclaimed (simulating worker completing vectors in backoff)
      const vecOnlyRegistry = createHandlerRegistry()
      vecOnlyRegistry.register("index.vectors", async (ctx, payload) => {
        const p = payload as { readonly documentVersionId: string }
        if (!container.services.index) throw new Error("Index service unavailable")
        return container.services.index.indexVectorsForVersion(
          { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
          p.documentVersionId as Parameters<typeof container.services.index.indexVectorsForVersion>[1],
          { signal: ctx.signal },
        )
      })
      const vecLoop = createWorkerJobLoop({
        workerId: "w-test-vec-only",
        queue: container.sqliteJobs ?? container.jobs,
        registry: vecOnlyRegistry,
        services: container.services,
        concurrency: 1,
      })
      expect(await vecLoop.tickOnce()).toBe(true)

      const dbMid = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const run1VecJobs = dbMid
        .prepare("select id, state, idempotency_key from job where type = 'index.vectors' and idempotency_key like ?")
        .all(`index.vectors:${dv.id}:retry:${retryJobId}%`) as { id: string; state: string; idempotency_key: string }[]
      const retryStillZero = dbMid.prepare("select state, attempts from job where id = ?").get(retryJobId) as { state: string; attempts: number }
      dbMid.close()
      expect(run1VecJobs).toHaveLength(1)
      expect(run1VecJobs[0].state).toBe("succeeded")
      expect(retryStillZero).toEqual({ state: "queued", attempts: 0 })

      // Clear blobs lease contention -> retryJobId reclaims with REUSED attempt=1 and succeeds
      failManifestLease = false
      await drainWorkerJobs(container)

      const dbEnd = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const retryEnd = dbEnd.prepare("select state, attempts from job where id = ?").get(retryJobId) as { state: string; attempts: number }
      const retryVecJobs = dbEnd
        .prepare("select id, state, idempotency_key from job where type = 'index.vectors' and idempotency_key like ? order by created_at asc, id asc")
        .all(`index.vectors:${dv.id}:retry:${retryJobId}%`) as { id: string; state: string; idempotency_key: string }[]
      const idxState = dbEnd
        .prepare("select keyword_state, vector_state from index_state where document_version_id = ? order by generation desc limit 1")
        .get(dv.id) as { keyword_state: string; vector_state: string }
      const liveItems = dbEnd
        .prepare("select id, title from item_version where document_version_id = ? and status = 'live' order by page_no asc")
        .all(dv.id) as { id: string; title: string }[]
      dbEnd.close()

      expect(retryEnd).toEqual({ state: "succeeded", attempts: 1 })
      expect(retryVecJobs).toHaveLength(2)
      expect(retryVecJobs[0].idempotency_key).not.toBe(retryVecJobs[1].idempotency_key)
      expect(retryVecJobs.every((j) => j.state === "succeeded")).toBe(true)
      expect(idxState).toEqual({ keyword_state: "ready", vector_state: "ready" })
      expect(liveItems.map((i) => i.title)).toEqual(["LeaseRun2P1", "LeaseRun2P2"])

      const docsEnd = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        data: { id: string; displayState: string }[]
      }).data
      expect(docsEnd.find((d) => d.id === dv.document_id)?.displayState).toBe("ready")

      // Vector index contains ONLY Run 2's current live item IDs (zero stale Run 1 or initial vectors)
      const unitVec = new Float32Array(256)
      unitVec[0] = 1
      const vecHits = await container.searchIndex.queryVector({
        arm: "vector",
        vector: unitVec,
        filter: { workspaceId: prep.defaultWorkspaceId },
        limit: 10,
      })
      expect(vecHits.candidates.map((c) => c.docId).toSorted()).toEqual(liveItems.map((i) => i.id).toSorted())

      // Same-generation dedup after completion: repeating live-retry refresh with Run 2's completed
      // refreshGeneration must NOT create a duplicate job or reset vector_state back to 'pending'.
      const run2Prefix = `index.vectors:${dv.id}:retry:${retryJobId}:`
      expect(retryVecJobs[1].idempotency_key.startsWith(run2Prefix)).toBe(true)
      const run2Generation = retryVecJobs[1].idempotency_key.slice(run2Prefix.length)
      if (!container.services.index) throw new Error("Index service unavailable")
      const dedupRes = await refreshLiveRetrySearchIndex({
        scope: { workspaceId: prep.defaultWorkspaceId, actor: { kind: "system", component: "worker" }, requestId: retryJobId },
        documentId: dv.document_id as Parameters<typeof refreshLiveRetrySearchIndex>[0]["documentId"],
        documentVersionId: dv.id as Parameters<typeof refreshLiveRetrySearchIndex>[0]["documentVersionId"],
        jobId: retryJobId as Parameters<typeof refreshLiveRetrySearchIndex>[0]["jobId"],
        refreshGeneration: run2Generation,
        indexService: container.services.index,
        jobs: container.jobs,
        vectorStoreEnabled: true,
        findExistingVectorJobState: (wsId, key) => {
          const checkDb = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
          try {
            const row = checkDb
              .prepare("select state from job where workspace_id = ? and type = 'index.vectors' and idempotency_key = ?")
              .get(wsId, key) as { readonly state: JobState } | undefined
            return row?.state ?? null
          } finally {
            checkDb.close()
          }
        },
      })
      expect(dedupRes).toEqual({
        idempotencyKey: retryVecJobs[1].idempotency_key,
        created: false,
        jobState: "succeeded",
      })

      const dbAfterDedup = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const vecCountAfterDedup = (
        dbAfterDedup
          .prepare("select count(*) as n from job where type = 'index.vectors' and idempotency_key like ?")
          .get(`index.vectors:${dv.id}:retry:${retryJobId}%`) as { n: number }
      ).n
      const idxAfterDedup = dbAfterDedup
        .prepare("select keyword_state, vector_state from index_state where document_version_id = ? order by generation desc limit 1")
        .get(dv.id) as { keyword_state: string; vector_state: string }
      dbAfterDedup.close()
      expect(vecCountAfterDedup).toBe(2)
      expect(idxAfterDedup).toEqual({ keyword_state: "ready", vector_state: "ready" })

      const docsAfterDedup = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        data: { id: string; displayState: string }[]
      }).data
      expect(docsAfterDedup.find((d) => d.id === dv.document_id)?.displayState).toBe("ready")
    } finally {
      await container.close()
      leaseWriter.close()
    }
  })

  it("prevents a stale previous-generation index.vectors run from prematurely flipping vector_state to ready after a newer live retry supersedes items", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blocker-b3-stale-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pages = ["StaleVec Page One", "StaleVec Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const titles = [
      "StaleInitP1",
      "StaleInitP2",
      "StaleRun1P1",
      "StaleRun1P2",
      "StaleRun2P1",
      "StaleRun2P2",
    ]
    const transport = createSimpleStage1Transport(() => {
      const title = titles[callNo] ?? "StaleRun2P2"
      callNo += 1
      return makeStage1OkOutcome([
        { kind: "chart", title, title_printed: true, summary: "Stale generation vector test", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "stale-gen-vec.pdf", bytes: pdf, idempotencyKey: "b3-stale-0000001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const dbInit = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = dbInit.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      dbInit.close()

      // Live Re-read #1 commits StaleRun1P1 & StaleRun1P2, sets vector_state='pending'
      const retry1 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retry1.status).toBe(202)
      await drainWorkerJobs(container, 1)

      // Start Run 1's vector indexing; right after its batch writes Run 1's vectors, Run 2 commits
      // StaleRun2P1 & StaleRun2P2 (superseding Run 1) and sets vector_state='pending'.
      if (!container.services.index) throw new Error("Index service unavailable")
      await container.services.index.indexVectorsForVersion(
        { workspaceId: prep.defaultWorkspaceId, actor: { kind: "system", component: "worker" }, requestId: "req-stale-v1" },
        dv.id as Parameters<typeof container.services.index.indexVectorsForVersion>[1],
        {
          onAfterBatch: async () => {
            const retry2 = await dispatch(
              new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
                method: "POST",
                headers: authHeaders({ "content-type": "application/json" }),
                body: JSON.stringify({}),
              }),
            )
            expect(retry2.status).toBe(202)
            const { jobId: retry2JobId } = (await retry2.json()) as { jobId: string }
            // Claim & execute ONLY Run 2's ingest.extract_version (without claiming queued index.vectors)
            const extractOnlyRegistry = createHandlerRegistry()
            extractOnlyRegistry.register("ingest.extract_version", async (ctx, payload) => {
              if (!container.services.stage1) throw new Error("Stage1 service unavailable")
              return container.services.stage1.runExtractVersion(
                {
                  workspaceId: ctx.job.workspaceId,
                  jobId: ctx.job.id,
                  attempt: ctx.attempt,
                  leaseOwner: ctx.leaseOwner,
                  signal: ctx.signal,
                },
                payload as Parameters<typeof container.services.stage1.runExtractVersion>[1],
              )
            })
            const extractLoop = createWorkerJobLoop({
              workerId: "w-test-extract-only",
              queue: container.sqliteJobs ?? container.jobs,
              registry: extractOnlyRegistry,
              services: container.services,
              concurrency: 1,
            })
            expect(await extractLoop.tickOnce()).toBe(true)
            const dbCheck = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
            const r2State = (dbCheck.prepare("select state from job where id = ?").get(retry2JobId) as { state: string }).state
            dbCheck.close()
            expect(r2State).toBe("succeeded")
          },
        },
      )

      // Stale Run 1 vector indexing MUST NOT have flipped vector_state to 'ready' while Run 2 items are unembedded
      const dbBeforeV2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const idxBeforeV2 = dbBeforeV2
        .prepare("select keyword_state, vector_state from index_state where document_version_id = ? order by generation desc limit 1")
        .get(dv.id) as { keyword_state: string; vector_state: string }
      dbBeforeV2.close()
      expect(idxBeforeV2).toEqual({ keyword_state: "ready", vector_state: "pending" })

      // Draining Run 2's queued index.vectors transitions to ready with ONLY Run 2 live item IDs
      await drainWorkerJobs(container)

      const dbEnd = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const idxEnd = dbEnd
        .prepare("select keyword_state, vector_state from index_state where document_version_id = ? order by generation desc limit 1")
        .get(dv.id) as { keyword_state: string; vector_state: string }
      const liveItems = dbEnd
        .prepare("select id, title from item_version where document_version_id = ? and status = 'live' order by page_no asc")
        .all(dv.id) as { id: string; title: string }[]
      dbEnd.close()
      expect(idxEnd).toEqual({ keyword_state: "ready", vector_state: "ready" })
      expect(liveItems.map((i) => i.title)).toEqual(["StaleRun2P1", "StaleRun2P2"])

      const unitVec = new Float32Array(256)
      unitVec[0] = 1
      const vecHits = await container.searchIndex.queryVector({
        arm: "vector",
        vector: unitVec,
        filter: { workspaceId: prep.defaultWorkspaceId },
        limit: 10,
      })
      expect(vecHits.candidates.map((c) => c.docId).toSorted()).toEqual(liveItems.map((i) => i.id).toSorted())
    } finally {
      await container.close()
    }
  })
})
