import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import { createFakePdfProcessor } from "../../../core/application/ports/pdf"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop, type WorkerQueueLike } from "../../../worker/job-loop"
import { drainWorkerJobs, generateDistinctPagesPdf } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "0.50",
}

function seedPublishedPdf(
  db: SqlDbLike,
  params: {
    readonly wsId: string
    readonly docId: string
    readonly dvId: string
    readonly srcId: string
    readonly title: string
    readonly pdfSha: string
    readonly pdfSizeBytes?: number
    readonly now: string
    readonly publishSeq?: number
  },
) {
  const { wsId, docId, dvId, srcId, title, pdfSha, pdfSizeBytes = 128, now, publishSeq = 1 } = params
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, ?, 'application/pdf', ?, ?)",
  ).run(wsId, pdfSha, pdfSizeBytes, pdfSha, now)
  db.prepare(
    "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)",
  ).run(wsId, srcId, now)
  db.prepare(
    "insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?)",
  ).run(wsId, docId, srcId, `${docId}.pdf`, title, now)
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
     values (?, ?, ?, 1, ?, 128, 1, 'published', ?, ?, ?)`,
  ).run(wsId, dvId, docId, pdfSha, publishSeq, now, now)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
}

function createWrappedLoop(params: {
  readonly workerId: string
  readonly queue: WorkerQueueLike
  readonly services: Parameters<typeof createWorkerJobLoop>[0]["services"]
}) {
  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  return createWorkerJobLoop({
    workerId: params.workerId,
    queue: params.queue,
    registry,
    services: params.services,
    concurrency: 1,
    leaseMs: 10_000,
  })
}

describe("Review fix 1: pre-start stale Chat scope, lease loss, and stop outcomes", () => {
  it("terminalizes failed ask/turn, clears active slot, releases holds, fails job, and makes zero gateway calls when pinned scope goes stale before worker start", async (ctx) => {
    const transport = createFakeGatewayTransport(() => {
      throw new Error("Gateway must not be called when scope is stale before worker start")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { gatewayTransport: transport },
    })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Inflation Brief", pdfSha: "1".repeat(64), now })
    })

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] },
    })).json()) as { id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What drove inflation?" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { id: string; askId: string; jobId: string }

    // Mutate pinned source to stale (trashed) BEFORE worker claims and starts the job
    await h.writer.write((db) => {
      db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(now, wsId, doc1)
    })

    const ran = await drainWorkerJobs(h.container)
    expect(ran).toBe(1)
    expect(transport.requests).toHaveLength(0)

    const dbState = h.writer.readOnly((db) => ({
      ask: db.prepare("select state, finished_at from ask where workspace_id = ? and id = ?").get(wsId, turn.askId) as {
        state: string
        finished_at: string | null
      },
      turn: db
        .prepare("select state, error_code, finished_at from conversation_turn where workspace_id = ? and id = ?")
        .get(wsId, turn.id) as { state: string; error_code: string | null; finished_at: string | null },
      job: db.prepare("select state, error_json, finished_at from job where workspace_id = ? and id = ?").get(wsId, turn.jobId) as {
        state: string
        error_json: string | null
        finished_at: string | null
      },
      heldHolds: db
        .prepare("select id from usage_reservation where workspace_id = ? and job_id = ? and state = 'held'")
        .all(wsId, turn.jobId),
      releasedHolds: db
        .prepare("select id from usage_reservation where workspace_id = ? and job_id = ? and state = 'released'")
        .all(wsId, turn.jobId),
      stages: (
        db.prepare("select stage from job_event where workspace_id = ? and job_id = ? order by seq asc").all(wsId, turn.jobId) as {
          stage: string
        }[]
      ).map((r) => r.stage),
    }))

    expect(dbState.ask.state).toBe("failed")
    expect(dbState.ask.finished_at).not.toBeNull()
    expect(dbState.turn).toMatchObject({ state: "failed", error_code: "scope_stale" })
    expect(dbState.turn.finished_at).not.toBeNull()
    expect(dbState.job.state).toBe("failed")
    expect(dbState.job.finished_at).not.toBeNull()
    expect(JSON.parse(dbState.job.error_json ?? "{}")).toMatchObject({ code: "scope_stale", retryable: false })
    expect(dbState.heldHolds).toHaveLength(0)
    expect(dbState.releasedHolds.length).toBeGreaterThanOrEqual(1)
    expect(dbState.stages).toContain("ask.failed")
    expect(dbState.stages).toContain("job.failed")
    expect(dbState.stages).not.toContain("job.succeeded")

    const view = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      activeTurnId: string | null
      scopeStatus: string
      turns: { id: string; state: string; error: { code: string } | null }[]
    }
    expect(view.activeTurnId).toBeNull()
    expect(view.scopeStatus).toBe("stale")
    expect(view.turns[0]).toMatchObject({ id: turn.id, state: "failed", error: { code: "scope_stale" } })
  })

  it("distinguishes pre-start lease loss (zero stale-worker writes; quarantines unknown cost on reap) and pre-start stop (canceled job outcome)", async (ctx) => {
    let nowMs = Date.parse("2027-01-01T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const transport = createFakeGatewayTransport(() => {
      throw new Error("Gateway must not be called on lease loss or pre-start stop")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { clock, gatewayTransport: transport },
    })
    const now = clock.now().toISOString()
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const doc2 = h.container.idGen.next("doc")
    const dv2 = h.container.idGen.next("dv")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Lease Report", pdfSha: "2".repeat(64), now, publishSeq: 1 })
      seedPublishedPdf(db, { wsId, docId: doc2, dvId: dv2, srcId, title: "Stop Report", pdfSha: "3".repeat(64), now, publishSeq: 2 })
    })

    // Case A: Lease expires after claim but BEFORE worker executes runAsk (with an in-flight dispatch to test quarantine on reap)
    const cnvLease = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] },
    })).json()) as { id: string }
    const leaseTurn = (await (await h.callApi("POST", `/v1/conversations/${cnvLease.id}/turns`, {
      body: { question: "Lease loss before start" },
    })).json()) as { id: string; askId: string; jobId: string }

    const baseQueue = h.container.sqliteJobs ?? h.container.jobs
    const expireBeforeExecQueue: WorkerQueueLike = {
      ...baseQueue,
      async claim(workerId, types, leaseMs) {
        const claimed = await baseQueue.claim(workerId, types, leaseMs)
        if (claimed?.id === leaseTurn.jobId) {
          await h.writer.write((db) => {
            const rsv = db
              .prepare("select id, micros from usage_reservation where workspace_id = ? and job_id = ?")
              .get(wsId, leaseTurn.jobId) as { id: string; micros: number }
            db.prepare(
              `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
               values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
            ).run(wsId, h.container.idGen.next("dsp"), cnvLease.id, leaseTurn.id, leaseTurn.askId, leaseTurn.jobId, rsv.id, rsv.micros, clock.now().toISOString())
            // Even if the source also goes stale, an expired-lease worker MUST NOT write
            db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(clock.now().toISOString(), wsId, doc1)
          })
          nowMs += 30_000
        }
        return claimed
      },
    }

    const staleLoop = createWrappedLoop({ workerId: "w-stale-prestart", queue: expireBeforeExecQueue, services: h.container.services })
    expect(await staleLoop.tickOnce()).toBe(true)
    expect(transport.requests).toHaveLength(0)

    // Stale worker performed ZERO writes to job, ask, turn, dispatch, or reservation
    const beforeReap = h.writer.readOnly((db) => ({
      jobState: (db.prepare("select state from job where workspace_id = ? and id = ?").get(wsId, leaseTurn.jobId) as { state: string }).state,
      askState: (db.prepare("select state from ask where workspace_id = ? and id = ?").get(wsId, leaseTurn.askId) as { state: string }).state,
      turnState: (db.prepare("select state from conversation_turn where workspace_id = ? and id = ?").get(wsId, leaseTurn.id) as { state: string }).state,
      dispatchState: (
        db.prepare("select state from conversation_dispatch where workspace_id = ? and job_id = ?").get(wsId, leaseTurn.jobId) as { state: string }
      ).state,
    }))
    expect(beforeReap).toEqual({
      jobState: "leased",
      askState: "queued",
      turnState: "queued",
      dispatchState: "dispatched",
    })

    // Authoritative reapExpired then marks job dead, terminalizes ask/turn, releases hold, and quarantines unknown dispatch cost
    expect(await baseQueue.reapExpired()).toBe(1)
    const afterReap = h.writer.readOnly((db) => ({
      jobState: (db.prepare("select state from job where workspace_id = ? and id = ?").get(wsId, leaseTurn.jobId) as { state: string }).state,
      askState: (db.prepare("select state from ask where workspace_id = ? and id = ?").get(wsId, leaseTurn.askId) as { state: string }).state,
      turn: db
        .prepare("select state, error_code, reconciliation_state, quarantined_micros from conversation_turn where workspace_id = ? and id = ?")
        .get(wsId, leaseTurn.id) as { state: string; error_code: string | null; reconciliation_state: string; quarantined_micros: number },
      held: db.prepare("select id from usage_reservation where workspace_id = ? and job_id = ? and state = 'held'").all(wsId, leaseTurn.jobId),
    }))
    expect(afterReap.jobState).toBe("dead")
    expect(afterReap.askState).toBe("failed")
    expect(afterReap.turn).toMatchObject({
      state: "failed",
      error_code: "unknown_dispatch_outcome",
      reconciliation_state: "quarantined",
    })
    expect(afterReap.turn.quarantined_micros).toBeGreaterThan(0)
    expect(afterReap.held).toHaveLength(0)

    // Case B: User stops turn AFTER claim but BEFORE worker executes runAsk
    const cnvStop = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: doc2, documentVersionId: dv2 }] },
    })).json()) as { id: string }
    const stopTurn = (await (await h.callApi("POST", `/v1/conversations/${cnvStop.id}/turns`, {
      body: { question: "Stop before start" },
    })).json()) as { id: string; askId: string; jobId: string }

    const stopAfterClaimQueue: WorkerQueueLike = {
      ...baseQueue,
      async claim(workerId, types, leaseMs) {
        const claimed = await baseQueue.claim(workerId, types, leaseMs)
        if (claimed?.id === stopTurn.jobId) {
          const stopRes = await h.callApi("POST", `/v1/conversations/${cnvStop.id}/stop`)
          expect(stopRes.status).toBe(200)
        }
        return claimed
      },
    }

    const stopLoop = createWrappedLoop({ workerId: "w-stop-prestart", queue: stopAfterClaimQueue, services: h.container.services })
    expect(await stopLoop.tickOnce()).toBe(true)
    expect(transport.requests).toHaveLength(0)

    const afterStop = h.writer.readOnly((db) => ({
      jobState: (db.prepare("select state from job where workspace_id = ? and id = ?").get(wsId, stopTurn.jobId) as { state: string }).state,
      askState: (db.prepare("select state from ask where workspace_id = ? and id = ?").get(wsId, stopTurn.askId) as { state: string }).state,
      turnState: (db.prepare("select state from conversation_turn where workspace_id = ? and id = ?").get(wsId, stopTurn.id) as { state: string }).state,
      held: db.prepare("select id from usage_reservation where workspace_id = ? and job_id = ? and state = 'held'").all(wsId, stopTurn.jobId),
      stages: (
        db.prepare("select stage from job_event where workspace_id = ? and job_id = ? order by seq asc").all(wsId, stopTurn.jobId as Id<"job">) as {
          stage: string
        }[]
      ).map((r) => r.stage),
    }))
    expect(afterStop.jobState).toBe("canceled")
    expect(afterStop.askState).toBe("canceled")
    expect(afterStop.turnState).toBe("canceled")
    expect(afterStop.held).toHaveLength(0)
    expect(afterStop.stages).toContain("job.canceled")
    expect(afterStop.stages).not.toContain("job.succeeded")
  })

  it("terminalizes turn, ask, and job when pinned scope becomes stale between last live check and finalization", async (ctx) => {
    const hooks: { onWordLayout?: () => Promise<void> } = {}
    let spanRefForWrite: {
      spanId: string
      documentVersionId: string
      pageNo: number
      textSha256: string
      normStart: number
      normEnd: number
    } | null = null
    const quoteText = "Core inflation eased sharply in 2025."

    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return modelOutcome({ requested: [], nextQuery: null })
      }
      if (!spanRefForWrite) throw new Error("Expected spanRefForWrite to be initialized")
      return modelOutcome({
        sentences: [{ kind: "quote", sentenceId: "s1", quote: quoteText, spanRef: spanRefForWrite }],
      })
    })
    const fakePdf = createFakePdfProcessor()
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: {
        role: "worker",
        gatewayTransport: transport,
        pdf: {
          ...fakePdf,
          async extractPageWordLayout() {
            if (hooks.onWordLayout) await hooks.onWordLayout()
            return null
          },
        },
      },
    })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "rf1-fin-seed" }
    const pdfBytes = generateDistinctPagesPdf([quoteText])
    const lease = await h.container.leases.acquire("blobs", "rf1-fin:1", 60_000)
    if (!lease) throw new Error("Expected blobs lease")
    let pdfSha = ""
    let textSha = ""
    try {
      pdfSha = (await h.container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 5 * 1024 * 1024 })).sha256
      textSha = (
        await h.container.blobs.put(scope, lease, new TextEncoder().encode(quoteText), { mime: "text/plain", maxBytes: 1024 * 1024 })
      ).sha256
    } finally {
      await h.container.leases.release("blobs", "rf1-fin:1", lease.epoch)
    }

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Finalize Race", pdfSha, pdfSizeBytes: pdfBytes.byteLength, now })
      db.prepare(
        "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, ?, 'text/plain', ?, ?)",
      ).run(wsId, textSha, Buffer.byteLength(quoteText), textSha, now)
      db.prepare("update page set text_sha256 = ?, has_text = 1, width_pt = 612, height_pt = 792, rotation = 0 where workspace_id = ? and document_version_id = ? and page_no = 1").run(
        textSha,
        wsId,
        dv1,
      )
    })

    const built = chunkPageTextSpans({
      hasher: h.container.hasher,
      workspaceId: wsId,
      corpusId: h.container.searchIndex.info.corpusId,
      documentId: doc1,
      documentVersionId: dv1,
      pageNo: 1,
      textSha256: textSha,
      rawText: quoteText,
    })
    const firstSpan = built[0]
    if (!firstSpan) throw new Error("Expected span")
    await h.container.searchIndex.ensure()
    await h.container.searchIndex.upsertPageSpans?.(built)
    spanRefForWrite = {
      spanId: firstSpan.spanId,
      documentVersionId: dv1,
      pageNo: 1,
      textSha256: textSha,
      normStart: firstSpan.normStart,
      normEnd: firstSpan.normEnd,
    }

    let layoutHookCalled = false
    hooks.onWordLayout = async () => {
      layoutHookCalled = true
      await h.writer.write((db) => {
        db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(now, wsId, doc1)
      })
    }

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] },
    })).json()) as { id: string }
    const turn = (await (await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to core inflation?" },
    })).json()) as { id: string; askId: string; jobId: string }

    expect(await drainWorkerJobs(h.container)).toBe(1)
    expect(layoutHookCalled).toBe(true)

    const finalState = h.writer.readOnly((db) => ({
      askState: (db.prepare("select state from ask where workspace_id = ? and id = ?").get(wsId, turn.askId) as { state: string }).state,
      turn: db
        .prepare("select state, error_code, settled_cost_micros from conversation_turn where workspace_id = ? and id = ?")
        .get(wsId, turn.id) as { state: string; error_code: string | null; settled_cost_micros: number },
      jobState: (db.prepare("select state from job where workspace_id = ? and id = ?").get(wsId, turn.jobId) as { state: string }).state,
      held: db.prepare("select id from usage_reservation where workspace_id = ? and job_id = ? and state = 'held'").all(wsId, turn.jobId),
    }))
    expect(finalState.askState).toBe("failed")
    expect(finalState.turn).toMatchObject({ state: "failed", error_code: "scope_stale" })
    expect(finalState.turn.settled_cost_micros).toBeGreaterThan(0)
    expect(finalState.jobState).toBe("failed")
    expect(finalState.held).toHaveLength(0)

    const convView = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      activeTurnId: string | null
      turns: { id: string; state: string; answer: unknown }[]
    }
    expect(convView.activeTurnId).toBeNull()
    expect(convView.turns[0]).toMatchObject({ id: turn.id, state: "failed", answer: null })
  })
})
