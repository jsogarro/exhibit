import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { createConversationDispatchRuntime } from "../../../core/application/chat/dispatch-lifecycle"
import { ConversationServiceError } from "../../../core/application/chat/errors"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { Id } from "../../../core/domain/ids"
import { GatewayError } from "../../../core/application/ports/gateway"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { authHeaders, drainWorkerJobs, TEST_TOKEN } from "../ingest/helpers"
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
    readonly now: string
    readonly publishSeq?: number
  },
) {
  const { wsId, docId, dvId, srcId, title, pdfSha, now, publishSeq = 1 } = params
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)",
  ).run(wsId, pdfSha, pdfSha, now)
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

async function captureAsyncError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn()
    return null
  } catch (err) {
    return err
  }
}

describe("C2 recovery, fencing, quarantine, concurrency, replay owner scope, and job/event authorization", () => {
  it("enforces idempotency required/thread-bound/replay-owner-scope, concurrent send exclusion, and explicit retry linkage", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const foreignUserId = h.container.idGen.next("usr")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Report 1", pdfSha: "a".repeat(64), now })
    })

    const cnv1 = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] } })).json()) as { id: string }
    const cnv2 = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] } })).json()) as { id: string }

    // Missing Idempotency-Key on appendTurn rejected with 400 and zero reservations
    const noKeyDispatch = createV1Dispatcher({ routes: V1_ROUTES, container: h.container, port: "3000", getLocalToken: () => TEST_TOKEN })
    const missingKeyRes = await noKeyDispatch(
      new Request(`http://127.0.0.1:3000/v1/conversations/${cnv1.id}/turns`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ question: "No key" }),
      }),
    )
    expect(missingKeyRes.status).toBe(400)
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=?").all(wsId))).toHaveLength(0)

    // Race two concurrent sends with different keys -> exactly 1 succeeds (202), loser gets 409, 1 reservation total
    const sharedKey = "idem-owner-scope-00000001"
    const [r1, r2] = await Promise.all([
      h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
        body: { question: "Concurrent race question" },
        headers: { "idempotency-key": sharedKey },
      }),
      h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
        body: { question: "Concurrent race question 2" },
        headers: { "idempotency-key": "idem-owner-scope-00000002" },
      }),
    ])
    const statuses = [r1.status, r2.status].toSorted((a, b) => a - b)
    expect(statuses).toEqual([202, 409])
    const winningTurn = (r1.status === 202 ? await r1.json() : await r2.json()) as { id: string; askId: string; jobId: string }
    const winningKey = r1.status === 202 ? sharedKey : "idem-owner-scope-00000002"
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=?").all(wsId))).toHaveLength(1)

    // Reusing the same Idempotency-Key against a DIFFERENT conversation is rejected with 422 without charging
    const crossThreadRes = await h.callApi("POST", `/v1/conversations/${cnv2.id}/turns`, {
      body: { question: r1.status === 202 ? "Concurrent race question" : "Concurrent race question 2" },
      headers: { "idempotency-key": winningKey },
    })
    expect(crossThreadRes.status).toBe(422)

    // Foreign principal sending the SAME Idempotency-Key + path + body does NOT receive owner's replay; gets 404
    const foreignPrincipal = {
      kind: "user" as const,
      userId: foreignUserId,
      workspaceId: wsId,
      role: "owner" as const,
      via: "local" as const,
    }
    const foreignDispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      container: h.container,
      port: "3000",
      getLocalToken: () => TEST_TOKEN,
      getLocalPrincipal: () => Promise.resolve(foreignPrincipal),
    })
    const foreignReplayAttempt = await foreignDispatch(
      new Request(`http://127.0.0.1:3000/v1/conversations/${cnv1.id}/turns`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", "idempotency-key": winningKey }),
        body: JSON.stringify({ question: r1.status === 202 ? "Concurrent race question" : "Concurrent race question 2" }),
      }),
    )
    expect(foreignReplayAttempt.status).toBe(404)
    expect(foreignReplayAttempt.headers.get("idempotent-replayed")).toBeNull()

    // Stop active turn, then verify explicit retry linkage and invalid retry rejection
    expect((await h.callApi("POST", `/v1/conversations/${cnv1.id}/stop`)).status).toBe(200)
    const missingRetryRes = await h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
      body: { question: "Bad retry target", retryOfTurnId: h.container.idGen.next("trn") },
      headers: { "idempotency-key": "idem-bad-retry-000000001" },
    })
    expect(missingRetryRes.status).toBe(404)

    const retryRes = await h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
      body: { question: "Retry canceled turn", retryOfTurnId: winningTurn.id },
      headers: { "idempotency-key": "idem-good-retry-00000001" },
    })
    expect(retryRes.status).toBe(202)
    const retried = (await retryRes.json()) as { id: string; seq: number; retryOfTurnId: string | null }
    expect(retried.seq).toBe(2)
    expect(retried.retryOfTurnId).toBe(winningTurn.id)
  })

  it("isolates foreign principals and shares across all conversation mutations, ask streams, and job reads/events/cancel without revealing existence", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const foreignUserId = h.container.idGen.next("usr")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Private Doc", pdfSha: "b".repeat(64), now })
    })

    const cnv = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] } })).json()) as { id: string }
    const turn = (await (await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Owner private question" },
      headers: { "idempotency-key": "idem-auth-turn-000000001" },
    })).json()) as { id: string; askId: Id<"ask">; jobId: Id<"job"> }

    const sharePrincipal = { kind: "share" as const, linkId: h.container.idGen.next("shr"), workspaceId: wsId }
    const foreignPrincipal = { kind: "user" as const, userId: foreignUserId, workspaceId: wsId, role: "owner" as const, via: "local" as const }
    const absentCnvId = h.container.idGen.next("cnv")
    const absentJobId = h.container.idGen.next("job")
    const conversations = h.container.services.conversations
    if (!conversations) throw new Error("conversations service expected")

    // Share rejected identically with 403/forbidden on all mutations for existing vs absent ID
    for (const op of [
      (id: string) => conversations.stop(sharePrincipal, id, "req-share-stop"),
      (id: string) => conversations.remove(sharePrincipal, id, "req-share-del"),
      (id: string) => conversations.appendTurn(sharePrincipal, { conversationId: id, input: { question: "x" }, requestId: "req-share-turn", source: "api" }),
    ]) {
      const e1 = await captureAsyncError(() => op(cnv.id))
      const e2 = await captureAsyncError(() => op(absentCnvId))
      expect(e1).toBeInstanceOf(ConversationServiceError)
      expect(e2).toBeInstanceOf(ConversationServiceError)
      expect(e1).toMatchObject({ status: 403, code: "forbidden" })
      expect(e2).toMatchObject({ status: 403, code: "forbidden", message: (e1 as ConversationServiceError).message })
    }

    // Foreign principal gets identical 404/not_found on mutations for existing vs absent ID
    for (const op of [
      (id: string) => conversations.stop(foreignPrincipal, id, "req-for-stop"),
      (id: string) => conversations.remove(foreignPrincipal, id, "req-for-del"),
      (id: string) => conversations.appendTurn(foreignPrincipal, { conversationId: id, input: { question: "x" }, requestId: "req-for-turn", source: "api" }),
    ]) {
      const e1 = await captureAsyncError(() => op(cnv.id))
      const e2 = await captureAsyncError(() => op(absentCnvId))
      expect(e1).toBeInstanceOf(ConversationServiceError)
      expect(e2).toBeInstanceOf(ConversationServiceError)
      expect(e1).toMatchObject({ status: 404, code: "not_found" })
      expect(e2).toMatchObject({ status: 404, code: "not_found", message: (e1 as ConversationServiceError).message })
    }

    const systemAsForeign = { kind: "system" as const, job: absentJobId, actAs: foreignPrincipal }
    const systemAsOwner = { kind: "system" as const, job: absentJobId, actAs: h.principal }

    // Seed a non-conversation workspace job to verify jobs.list filters conversation jobs BEFORE pagination/hasMore
    const nonConvJobId = h.container.idGen.next("job")
    await h.writer.write((db) => {
      db.prepare(
        `insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
         values (?, ?, 'retention.sweep', 'queued', ?, 1, 'ret-key-1', '{}', ?, ?)`,
      ).run(wsId, nonConvJobId, now, "2027-01-01T11:59:00.000Z", now)
    })

    // Ask and Job reads/events/cancel isolated for foreign, share, and system-as-foreign without revealing existence
    expect(h.container.services.asks?.get(foreignPrincipal, turn.askId)).toBeNull()
    expect(h.container.services.asks?.watch(foreignPrincipal, turn.askId)).toBeNull()

    for (const denied of [foreignPrincipal, sharePrincipal, systemAsForeign] as const) {
      expect(await h.container.services.jobs.get(denied, turn.jobId)).toBeNull()
      expect(await h.container.services.jobs.get(denied, absentJobId)).toBeNull()
      expect(await h.container.services.jobs.events(denied, turn.jobId, 0)).toBeNull()
      const listed = await h.container.services.jobs.list(denied, { limit: 1 })
      expect(listed.data.map((j) => j.id)).toEqual([nonConvJobId])
      expect(listed.page.hasMore).toBe(false)
      expect((await h.container.services.jobs.cancel(denied, turn.jobId, { requestId: "denied-cancel" })).status).toBe("not_found")
    }

    // Owner and system-acting-as-owner still see the conversation job intact
    expect((await h.container.services.jobs.get(h.principal, turn.jobId))?.state).toBe("queued")
    expect((await h.container.services.jobs.get(systemAsOwner, turn.jobId))?.state).toBe("queued")

    // Deleted thread with retained usage_ledger must NOT expose its ask.run job via /v1/jobs
    await h.writer.write((db) => {
      db.prepare(
        `insert into usage_ledger (workspace_id, id, user_id, job_id, ask_id, request_id, task, source, rule_table_version, rule_id, model_requested, cache_hit, cost_micros, cost_source, status, created_at)
         values (?, ?, ?, ?, ?, 'req-del', 'answer.plan', 'api', 'tv1', 'r1', 'm1', 0, 7500, 'provider', 'ok', ?)`,
      ).run(wsId, h.container.idGen.next("ldg"), h.principal.userId, turn.jobId, turn.askId, now)
    })
    expect((await h.callApi("DELETE", `/v1/conversations/${cnv.id}`)).status).toBe(200)
    expect(h.writer.readOnly((db) => db.prepare("select cost_micros from usage_ledger where workspace_id=? and ask_id=?").all(wsId, turn.askId))).toEqual([
      { cost_micros: 7500 },
    ])
    for (const reader of [foreignPrincipal, sharePrincipal, h.principal] as const) {
      expect(await h.container.services.jobs.get(reader, turn.jobId)).toBeNull()
      expect(await h.container.services.jobs.events(reader, turn.jobId, 0)).toBeNull()
      expect((await h.container.services.jobs.list(reader, { limit: 24 })).data.map((j) => j.id)).not.toContain(turn.jobId)
    }
  })

  it("quarantines unknown dispatch outcomes without resending, counts quarantined spend against thread budget, and blocks stale source mid-turn", async (ctx) => {
    const transport = createFakeGatewayTransport(() => {
      throw new GatewayError("gateway_timeout", "Simulated mid-flight disconnect")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: { ...TEST_CONFIG, CS_CHAT_MAX_USD_PER_THREAD: "0.08" },
      overrides: { gatewayTransport: transport },
    })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Budget Doc", pdfSha: "c".repeat(64), now })
    })
    const cnv = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] } })).json()) as { id: string }
    const turn1 = (await (await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Timeout test" },
      headers: { "idempotency-key": "idem-quarantine-00000001" },
    })).json()) as { id: string }

    await drainWorkerJobs(h.container)

    // Unknown outcome MUST NEVER auto-retry or fallback to secondary model
    expect(transport.requests).toHaveLength(1)
    expect(transport.requests[0]?.task).toBe("answer.plan")

    const view = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      totalQuarantinedMicros: number
      turns: { state: string; cost: { quarantinedMicros: number; reconciliationState: string }; error: { code: string } | null }[]
    }
    expect(view.totalQuarantinedMicros).toBe(50_000)
    expect(view.turns[0]).toMatchObject({
      state: "failed",
      cost: { quarantinedMicros: 50_000, reconciliationState: "quarantined" },
      error: { code: "unknown_dispatch_outcome" },
    })
    // Held reservation released after quarantine
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(wsId))).toHaveLength(0)

    // Next turn needs 50,000 micros starting hold; 50,000 quarantined + 50,000 > 80,000 thread limit -> 429 budget_exhausted
    const blockedRetry = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Retry past thread budget", retryOfTurnId: turn1.id },
      headers: { "idempotency-key": "idem-quarantine-00000002" },
    })
    expect(blockedRetry.status).toBe(429)
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(wsId))).toHaveLength(0)
  })

  it("reconciles lease expiry on worker death, fences stale workers, prevents late publication on mid-turn stop or source trash, and runs idempotent startup repair", async (ctx) => {
    let nowMs = new Date("2027-01-01T12:00:00.000Z").getTime()
    const clock = { now: () => new Date(nowMs) }

    let releasePlan!: () => void
    const planStarted = new Promise<void>((resolve) => {
      releasePlan = resolve
    })
    let allowPlanReturn!: () => void
    const planGate = new Promise<void>((resolve) => {
      allowPlanReturn = resolve
    })
    let trashOnSecondTurn = false
    let docToTrash = ""
    let writerRef: Awaited<ReturnType<typeof createChatHarness>>["writer"] | null = null
    let wsRef = ""

    const transport = createFakeGatewayTransport(async (req) => {
      if (trashOnSecondTurn && req.task === "answer.plan" && writerRef) {
        await writerRef.write((db) => {
          db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(
            new Date(nowMs).toISOString(), wsRef, docToTrash,
          )
        })
      } else if (!trashOnSecondTurn && req.task === "answer.plan") {
        releasePlan()
        await planGate
      }
      return {
        kind: "ok",
        payload: { text: JSON.stringify(req.task === "answer.plan" ? { requested: [], nextQuery: null } : { sentences: [] }), finishReason: "STOP" },
        actualModel: req.model,
        actualProvider: "Google AI Studio",
        inputTokens: 50,
        outputTokens: 10,
        providerCostUsd: 0.01,
        latencyMs: 5,
      }
    })

    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { clock, gatewayTransport: transport },
    })
    writerRef = h.writer
    wsRef = h.principal.workspaceId
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const doc2 = h.container.idGen.next("doc")
    const dv2 = h.container.idGen.next("dv")
    docToTrash = doc2

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Stop & Lease Doc", pdfSha: "d".repeat(64), now: clock.now().toISOString(), publishSeq: 1 })
      seedPublishedPdf(db, { wsId, docId: doc2, dvId: dv2, srcId, title: "Trash Mid-Turn Doc", pdfSha: "e".repeat(64), now: clock.now().toISOString(), publishSeq: 2 })
    })

    // 1. Mid-turn stop prevents late publication and answer.write dispatch
    const cnv1 = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] } })).json()) as { id: string }
    const turn1 = (await (await h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
      body: { question: "Mid-turn stop test" },
      headers: { "idempotency-key": "idem-midstop-0000000001" },
    })).json()) as { id: string; askId: string; jobId: string }

    const drainPromise = drainWorkerJobs(h.container)
    await planStarted
    const stopRes = await h.callApi("POST", `/v1/conversations/${cnv1.id}/stop`)
    expect(stopRes.status).toBe(200)
    const beforeReturn = (await (await h.callApi("GET", `/v1/conversations/${cnv1.id}`)).json()) as {
      turns: { id: string; state: string; answer: unknown; cost: { quarantinedMicros: number; settledMicros: number; reconciliationState: string } }[]
    }
    expect(beforeReturn.turns[0]).toMatchObject({
      id: turn1.id,
      state: "canceled",
      answer: null,
      cost: { quarantinedMicros: 50_000, settledMicros: 0, reconciliationState: "quarantined" },
    })

    allowPlanReturn()
    await drainPromise

    // Only answer.plan ran; answer.write blocked; turn stays canceled (no late publication!) and late settlement reconciles quarantine without double-counting
    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan"])
    const afterStop = (await (await h.callApi("GET", `/v1/conversations/${cnv1.id}`)).json()) as {
      turns: { id: string; state: string; answer: unknown; cost: { quarantinedMicros: number; settledMicros: number; reconciliationState: string } }[]
    }
    expect(afterStop.turns[0]).toMatchObject({
      id: turn1.id,
      state: "canceled",
      answer: null,
      cost: { quarantinedMicros: 0, settledMicros: 10_000, reconciliationState: "reconciled" },
    })

    // 2. Worker crash mid-turn + lease expiry -> reapExpired terminalizes turn+ask, quarantines dispatch, frees slot
    const turn2 = (await (await h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
      body: { question: "Lease expiry crash test", retryOfTurnId: turn1.id },
      headers: { "idempotency-key": "idem-lease-crash-000001" },
    })).json()) as { id: string; askId: string; jobId: string }

    const claimed = await h.container.jobs.claim("dead-worker-1", ["ask.run"], 30_000)
    expect(claimed?.id).toBe(turn2.jobId)
    await h.writer.write((db) => {
      const rsv = db.prepare("select id, micros from usage_reservation where workspace_id=? and job_id=?").get(wsId, turn2.jobId) as { id: string; micros: number }
      db.prepare("update ask set state='running' where workspace_id=? and id=?").run(wsId, turn2.askId)
      db.prepare("update conversation_turn set state='running', started_at=? where workspace_id=? and id=?").run(clock.now().toISOString(), wsId, turn2.id)
      db.prepare(
        `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
         values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
      ).run(wsId, h.container.idGen.next("dsp"), cnv1.id, turn2.id, turn2.askId, turn2.jobId, rsv.id, rsv.micros, clock.now().toISOString())
    })

    // Advance past lease_expires_at: stale worker MUST be fenced BEFORE reap as well as AFTER reap
    nowMs += 60_000
    const chatService = h.container.services.chat
    if (!chatService) throw new Error("chat service expected")
    const staleRuntime = createConversationDispatchRuntime(
      {
        writer: h.writer,
        clock,
        idGen: h.container.idGen,
        hasher: h.container.hasher,
        meter: h.container.usageMeter,
        chat: chatService,
      },
      {
        workspaceId: wsId,
        jobId: turn2.jobId as Id<"job">,
        askId: turn2.askId as Id<"ask">,
        conversationId: cnv1.id as Id<"cnv">,
        turnId: turn2.id as Id<"trn">,
        principal: h.principal,
        lease: { workerId: "dead-worker-1", attempt: 1 },
      },
    )
    expect(() => staleRuntime.checkScopeAndFence()).toThrow(GatewayError)
    const finalizedBeforeReap = await h.writer.write((db) => staleRuntime.finalizeTurnInTx(db, "abstained", clock.now().toISOString()))
    expect(finalizedBeforeReap).toBe(false)
    const failedBeforeReap = await h.writer.write((db) =>
      staleRuntime.failTurnInTx(db, { state: "failed", nowIso: clock.now().toISOString(), code: "late", message: "late" }),
    )
    expect(failedBeforeReap).toBe(false)

    expect(await h.container.jobs.reapExpired()).toBe(1)
    expect(() => staleRuntime.checkScopeAndFence()).toThrow(GatewayError)
    const finalizedAfterReap = await h.writer.write((db) => staleRuntime.finalizeTurnInTx(db, "abstained", clock.now().toISOString()))
    expect(finalizedAfterReap).toBe(false)

    const afterReap = (await (await h.callApi("GET", `/v1/conversations/${cnv1.id}`)).json()) as {
      activeTurnId: string | null
      turns: { id: string; state: string; error: { code: string } | null; cost: { quarantinedMicros: number } }[]
    }
    expect(afterReap.activeTurnId).toBeNull()
    expect(afterReap.turns[1]).toMatchObject({
      id: turn2.id,
      state: "failed",
      error: { code: "unknown_dispatch_outcome" },
      cost: { quarantinedMicros: 50_000 },
    })

    // 3. Stale source trashed mid-turn blocks answer.write dispatch and refuses release
    trashOnSecondTurn = true
    const cnv2 = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: doc2, documentVersionId: dv2 }] } })).json()) as { id: string }
    const turnTrash = (await (await h.callApi("POST", `/v1/conversations/${cnv2.id}/turns`, {
      body: { question: "Trashed mid-turn test" },
      headers: { "idempotency-key": "idem-midtrash-000000001" },
    })).json()) as { id: string }
    const reqsBeforeTrash = transport.requests.length
    await drainWorkerJobs(h.container)
    // Only answer.plan dispatched; answer.write blocked because doc2 was trashed mid-turn!
    expect(transport.requests.slice(reqsBeforeTrash).map((r) => r.task)).toEqual(["answer.plan"])
    const trashView = (await (await h.callApi("GET", `/v1/conversations/${cnv2.id}`)).json()) as {
      scopeStatus: string
      turns: { id: string; state: string; answer: unknown }[]
    }
    expect(trashView.scopeStatus).toBe("stale")
    expect(trashView.turns[0]).toMatchObject({ id: turnTrash.id, state: "failed", answer: null })

    // 4. Startup repairStranded repairs stranded turns & standalone asks idempotently
    const strandedTurn = (await (await h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
      body: { question: "Stranded startup repair test", retryOfTurnId: turn2.id },
      headers: { "idempotency-key": "idem-stranded-000000001" },
    })).json()) as { id: string; askId: string; jobId: string }

    const standaloneAskId = h.container.idGen.next("ask")
    const standaloneJobId = h.container.idGen.next("job")
    await h.writer.write((db) => {
      const tIso = clock.now().toISOString()
      db.prepare("update job set state='dead', finished_at=?, updated_at=? where workspace_id=? and id=?").run(tIso, tIso, wsId, strandedTurn.jobId)
      db.prepare(
        "insert into ask (workspace_id, id, created_by, principal_json, question, state, created_at) values (?, ?, ?, ?, 'Standalone stranded', 'running', ?)",
      ).run(wsId, standaloneAskId, h.principal.userId, JSON.stringify(h.principal), tIso)
      db.prepare(
        `insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at, finished_at)
         values (?, ?, 'ask.run', 'dead', ?, 1, ?, '{}', ?, ?, ?)`,
      ).run(wsId, standaloneJobId, tIso, standaloneAskId, tIso, tIso, tIso)
    })

    const convService = h.container.services.conversations
    if (!convService) throw new Error("conversations service expected")
    const report1 = await convService.repairStranded()
    expect(report1.repairedTurns).toBe(1)
    expect(report1.repairedAsks).toBe(1)
    expect(report1.releasedReservations).toBeGreaterThanOrEqual(1)
    const report2 = await convService.repairStranded()
    expect(report2).toEqual({ repairedTurns: 0, repairedAsks: 0, quarantinedDispatches: 0, releasedReservations: 0 })
  })
})
