import { describe, expect, it } from "vitest"

import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { deleteConversationInDb } from "../../../core/application/chat/conversation-ops"
import { reconcileTerminalAskJobInDb, repairStrandedChatState } from "../../../core/application/chat/recovery"
import type { LocalUserPrincipal, Principal } from "../../../core/application/local/principal"
import { GatewayError, type CallRecord, type UsageReservation } from "../../../core/application/ports/gateway"
import { reserveInSqlDb } from "../../../core/application/usage/reserve-sql"
import type { Id, IdGen } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

type ApiKeyPrincipal = Extract<Principal, { readonly kind: "apiKey" }>

const START_ISO = "2027-01-01T12:00:00.000Z"
const REMOTE_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.08",
  CS_CHAT_MAX_USD_PER_THREAD: "0.08",
}

async function seedDoc(
  writer: SqliteCatalogStore["writer"],
  params: { readonly wsId: Id<"ws">; readonly idGen: IdGen },
): Promise<{ readonly docId: Id<"doc">; readonly dvId: Id<"dv"> }> {
  const { wsId, idGen } = params
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const pdfSha = "6".repeat(64)
  await writer.write((db) => {
    db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(
      wsId, srcId, START_ISO,
    )
    db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)").run(
      wsId, pdfSha, pdfSha, START_ISO,
    )
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'q-doc.pdf', 'Quarantine Doc', ?)").run(
      wsId, docId, srcId, START_ISO,
    )
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, START_ISO, START_ISO)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
  })
  return { docId, dvId }
}

function makeReconcileCall(params: {
  readonly idGen: IdGen
  readonly rsv: UsageReservation
  readonly costMicros: number
  readonly createdAt: string
}): CallRecord {
  const { idGen, rsv, costMicros, createdAt } = params
  return {
    id: idGen.next("ldg"),
    workspaceId: rsv.workspaceId,
    userId: rsv.userId,
    apiKeyId: rsv.apiKeyId,
    jobId: rsv.jobId,
    askId: null,
    requestId: "reconcile-req",
    task: "answer.plan",
    source: "job",
    ruleTableVersion: "tv1",
    ruleId: "chat-answer-plan-v1",
    modelRequested: "google/gemini-2.5-flash-lite",
    modelActual: "google/gemini-2.5-flash-lite",
    providerActual: "Google AI Studio",
    fallbackReason: null,
    inputTokens: 100,
    outputTokens: 50,
    images: null,
    audioMs: null,
    latencyMs: 50,
    cacheHit: false,
    cacheKey: null,
    promptSha: null,
    schemaSha: null,
    costMicros,
    costSource: "provider",
    status: "ok",
    createdAt,
  }
}

describe("PR2 fix 2: durable once-only quarantine spend across all caps, users, API keys, TTL, deletion, and reconciliation", () => {
  it("enforces quarantined unknown-outcome spend across threads, users, TTL expiry, and conversation deletion without synthetic ledger or double count on settlement", async (ctx) => {
    let nowMs = new Date(START_ISO).getTime()
    const clock = { now: () => new Date(nowMs) }
    const transport = createFakeGatewayTransport(() => {
      throw new GatewayError("gateway_timeout", "Simulated mid-flight disconnect")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { clock, role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const userA = h.principal
    const userBId = h.container.idGen.next("usr")
    const userB: LocalUserPrincipal = {
      kind: "user",
      userId: userBId,
      workspaceId: wsId,
      role: "editor",
      via: "local",
    }

    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })
    await h.writer.write((db) => {
      db.prepare("insert into app_user (id, display_name, created_at, deleted_at) values (?, 'User B', ?, ?)").run(
        userBId, START_ISO, START_ISO,
      )
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'day', 80000, 'block'), (?, 'user', ?, 'day', 80000, 'block'), (?, 'user', ?, 'day', 80000, 'block')",
      ).run(wsId, wsId, wsId, userA.userId, wsId, userBId)
    })

    const cnv1 = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }
    const cnv2 = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }

    const turnRes = await h.callApi("POST", `/v1/conversations/${cnv1.id}/turns`, {
      body: { question: "Trigger mid-flight timeout" },
    })
    expect(turnRes.status).toBe(202)
    const turn1 = (await turnRes.json()) as { readonly id: string; readonly jobId: Id<"job"> }
    await drainWorkerJobs(h.container)

    const ledgerCount = h.writer.readOnly(
      (db) => (db.prepare("select count(*) as n from usage_ledger where workspace_id = ?").get(wsId) as { readonly n: number }).n,
    )
    expect(ledgerCount).toBe(0)
    const heldAfter = h.writer.readOnly((db) =>
      db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(wsId),
    )
    expect(heldAfter).toHaveLength(0)

    const capA = h.container.services.chat?.getCapabilities(userA)
    expect(capA?.ready).toBe(false)
    expect(capA?.state).toBe("budget_exhausted")
    expect(capA?.limits.remainingWorkspaceMicros).toBe(30_000)
    expect(capA?.limits.remainingPrincipalMicros).toBe(30_000)

    const capB = h.container.services.chat?.getCapabilities(userB)
    expect(capB?.ready).toBe(false)
    expect(capB?.state).toBe("budget_exhausted")
    expect(capB?.limits.remainingWorkspaceMicros).toBe(30_000)
    expect(capB?.limits.remainingPrincipalMicros).toBe(80_000)

    const crossThreadRes = await h.callApi("POST", `/v1/conversations/${cnv2.id}/turns`, {
      body: { question: "Cross-thread attempt after quarantine" },
    })
    expect(crossThreadRes.status).toBe(429)

    const directReserveB = await h.container.usageMeter.reserve(userB, null, "answer.plan", 50_000)
    expect(directReserveB.ok).toBe(false)
    if (!directReserveB.ok) {
      expect(directReserveB.reason).toBe("cap")
      expect(directReserveB.remainingMicros).toBe(30_000)
    }

    nowMs += 10 * 60_000
    await h.container.usageMeter.reapExpired()
    expect(h.container.services.chat?.getCapabilities(userA).limits.remainingWorkspaceMicros).toBe(30_000)
    expect(h.container.services.chat?.getCapabilities(userA).ready).toBe(false)

    const qRsvRow = h.writer.readOnly(
      (db) =>
        db
          .prepare("select id, job_id, user_id, api_key_id, task, micros, created_at, expires_at from usage_reservation where workspace_id = ? and job_id = ? limit 1")
          .get(wsId, turn1.jobId) as {
          readonly id: Id<"rsv">
          readonly job_id: Id<"job"> | null
          readonly user_id: Id<"usr"> | null
          readonly api_key_id: Id<"key"> | null
          readonly task: "answer.plan"
          readonly micros: number
          readonly created_at: string
          readonly expires_at: string
        },
    )

    const delRes = await h.callApi("DELETE", `/v1/conversations/${cnv1.id}`)
    expect(delRes.status).toBe(200)
    expect(await delRes.json()).toEqual({ id: cnv1.id })
    expect(h.container.services.chat?.getCapabilities(userA).limits.remainingWorkspaceMicros).toBe(30_000)
    expect(h.container.services.chat?.getCapabilities(userA).limits.remainingPrincipalMicros).toBe(30_000)
    expect((await h.callApi("POST", `/v1/conversations/${cnv2.id}/turns`, {
      body: { question: "Attempt after deleting quarantined conversation" },
    })).status).toBe(429)

    const qRsv: UsageReservation = {
      id: qRsvRow.id,
      workspaceId: wsId,
      jobId: qRsvRow.job_id,
      userId: qRsvRow.user_id,
      apiKeyId: qRsvRow.api_key_id,
      task: qRsvRow.task,
      micros: qRsvRow.micros,
      createdAt: qRsvRow.created_at,
      expiresAt: qRsvRow.expires_at,
    }
    await h.container.usageMeter.settle(
      qRsv,
      makeReconcileCall({ idGen: h.container.idGen, rsv: qRsv, costMicros: 20_000, createdAt: clock.now().toISOString() }),
    )
    const capAfterReconcile = h.container.services.chat?.getCapabilities(userA)
    expect(capAfterReconcile?.limits.remainingWorkspaceMicros).toBe(60_000)
    expect(capAfterReconcile?.limits.remainingPrincipalMicros).toBe(60_000)
    expect(capAfterReconcile?.ready).toBe(true)

    nowMs = new Date("2027-01-02T00:05:00.000Z").getTime()
    expect(h.container.services.chat?.getCapabilities(userA).limits.remainingWorkspaceMicros).toBe(80_000)
  })

  it("enforces once-only quarantine on recovery, API key caps, job/thread budgets, expired/other holds, delete-while-dispatched, and settled-before-crash", async (ctx) => {
    const nowIso = START_ISO
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker" },
    })
    const wsId = h.principal.workspaceId
    const keyAId = h.container.idGen.next("key")
    const keyBId = h.container.idGen.next("key")
    const keyCId = h.container.idGen.next("key")
    const apiPrincipalA: ApiKeyPrincipal = {
      kind: "apiKey",
      keyId: keyAId,
      userId: h.principal.userId,
      workspaceId: wsId,
      role: "owner",
      scopes: new Set(["ask", "read", "write"]),
    }
    const apiPrincipalB: ApiKeyPrincipal = {
      kind: "apiKey",
      keyId: keyBId,
      userId: h.principal.userId,
      workspaceId: wsId,
      role: "owner",
      scopes: new Set(["ask", "read", "write"]),
    }
    const apiPrincipalC: ApiKeyPrincipal = {
      kind: "apiKey",
      keyId: keyCId,
      userId: h.principal.userId,
      workspaceId: wsId,
      role: "owner",
      scopes: new Set(["ask", "read", "write"]),
    }
    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })
    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'api_key', ?, 'day', 80000, 'block'), (?, 'api_key', ?, 'day', 80000, 'block'), (?, 'api_key', ?, 'day', 80000, 'block')",
      ).run(wsId, keyAId, wsId, keyBId, wsId, keyCId)
    })

    const cnv = await h.container.services.conversations?.create(
      apiPrincipalA,
      { sources: [{ documentId: docId, documentVersionId: dvId }] },
      "req-q-cnv-1",
    )
    if (!cnv) throw new Error("Expected conversation created")
    const turn = await h.container.services.conversations?.appendTurn(apiPrincipalA, {
      conversationId: cnv.id,
      input: { question: "In-flight recovery test" },
      requestId: "req-q-rec-1",
      source: "api",
    })
    if (!turn) throw new Error("Expected turn created")

    const otherJobId = h.container.idGen.next("job")
    const expiredRsvId = h.container.idGen.next("rsv")
    const activeOtherRsvId = h.container.idGen.next("rsv")
    await h.writer.write((db) => {
      const rsv = db
        .prepare("select id, micros from usage_reservation where workspace_id = ? and job_id = ?")
        .get(wsId, turn.jobId) as { readonly id: string; readonly micros: number }
      db.prepare(
        `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
         values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
      ).run(wsId, h.container.idGen.next("dsp"), cnv.id, turn.id, turn.askId, turn.jobId, rsv.id, rsv.micros, nowIso)
      db.prepare(
        `insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, budget_micros, created_at, updated_at)
         values (?, ?, 'ask.run', 'leased', ?, 1, 'other-job-key', '{}', 80000, ?, ?)`,
      ).run(wsId, otherJobId, nowIso, nowIso, nowIso)
      db.prepare(
        `insert into usage_reservation (workspace_id, id, job_id, user_id, api_key_id, task, micros, state, created_at, expires_at)
         values (?, ?, ?, ?, ?, 'answer.plan', 15000, 'held', ?, '2027-01-01T11:50:00.000Z'),
                (?, ?, ?, ?, ?, 'answer.plan', 10000, 'held', ?, '2027-01-01T12:10:00.000Z')`,
      ).run(wsId, expiredRsvId, otherJobId, h.principal.userId, keyAId, nowIso, wsId, activeOtherRsvId, otherJobId, h.principal.userId, keyAId, nowIso)

      reconcileTerminalAskJobInDb(db, {
        workspaceId: wsId,
        jobId: turn.jobId,
        terminalJobState: "dead",
        nowIso,
        errorCode: "worker_lost",
        errorMessage: "Worker lost while dispatched",
      })
    })

    const capKeyA = h.container.services.chat?.getCapabilities(apiPrincipalA)
    expect(capKeyA?.limits.remainingPrincipalMicros).toBe(20_000)
    expect(capKeyA?.ready).toBe(false)
    expect(h.container.services.chat?.getCapabilities(apiPrincipalB).limits.remainingPrincipalMicros).toBe(80_000)

    const jobReserve = h.writer.readOnly((db) =>
      reserveInSqlDb(db, {
        reservation: {
          id: h.container.idGen.next("rsv"),
          workspaceId: wsId,
          jobId: turn.jobId,
          userId: h.principal.userId,
          apiKeyId: keyBId,
          task: "answer.write",
          micros: 35_000,
          createdAt: nowIso,
          expiresAt: "2027-01-01T12:05:00.000Z",
        },
        nowIso,
      }),
    )
    expect(jobReserve).toEqual({ ok: false, reason: "job_budget", remainingMicros: 30_000 })

    const threadReserve = h.writer.readOnly((db) =>
      reserveInSqlDb(db, {
        reservation: {
          id: h.container.idGen.next("rsv"),
          workspaceId: wsId,
          jobId: null,
          userId: h.principal.userId,
          apiKeyId: keyBId,
          task: "answer.plan",
          micros: 35_000,
          createdAt: nowIso,
          expiresAt: "2027-01-01T12:05:00.000Z",
        },
        nowIso,
        threadBudget: { limitMicros: 80_000, siblingJobIds: [], conversationId: cnv.id },
      }),
    )
    expect(threadReserve).toEqual({ ok: false, reason: "thread_budget", remainingMicros: 30_000 })

    // Delete-while-dispatched quarantines durably against API key B
    const cnvDel = await h.container.services.conversations?.create(
      apiPrincipalB,
      { sources: [{ documentId: docId, documentVersionId: dvId }] },
      "req-q-cnv-2",
    )
    if (!cnvDel) throw new Error("Expected second conversation")
    const turnDel = await h.container.services.conversations?.appendTurn(apiPrincipalB, {
      conversationId: cnvDel.id,
      input: { question: "Delete while in-flight" },
      requestId: "req-q-del-1",
      source: "api",
    })
    if (!turnDel) throw new Error("Expected turnDel")
    await h.writer.write((db) => {
      const rsv = db
        .prepare("select id, micros from usage_reservation where workspace_id = ? and job_id = ?")
        .get(wsId, turnDel.jobId) as { readonly id: string; readonly micros: number }
      db.prepare(
        `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
         values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
      ).run(wsId, h.container.idGen.next("dsp"), cnvDel.id, turnDel.id, turnDel.askId, turnDel.jobId, rsv.id, rsv.micros, nowIso)
      deleteConversationInDb(db, { workspaceId: wsId, userId: h.principal.userId, conversationId: cnvDel.id, nowIso })
    })
    expect(h.container.services.chat?.getCapabilities(apiPrincipalB).limits.remainingPrincipalMicros).toBe(30_000)
    expect(h.container.services.chat?.getCapabilities(apiPrincipalB).ready).toBe(false)

    // Direction A: crash AFTER usageMeter.settle wrote usage_ledger + settled reservation, BEFORE conversation_dispatch flipped from 'dispatched' -> recovery & repairDanglingDispatchesAndHoldsInDb MUST NOT double-charge
    const cnvSettled = await h.container.services.conversations?.create(
      apiPrincipalC,
      { sources: [{ documentId: docId, documentVersionId: dvId }] },
      "req-q-cnv-3",
    )
    if (!cnvSettled) throw new Error("Expected third conversation")
    const turnSettled = await h.container.services.conversations?.appendTurn(apiPrincipalC, {
      conversationId: cnvSettled.id,
      input: { question: "Crash after settle before dispatch outcome" },
      requestId: "req-q-set-1",
      source: "api",
    })
    if (!turnSettled) throw new Error("Expected turnSettled")
    const settledRsv = h.writer.readOnly(
      (db) =>
        db
          .prepare("select id, job_id, user_id, api_key_id, task, micros, created_at, expires_at from usage_reservation where workspace_id = ? and job_id = ? limit 1")
          .get(wsId, turnSettled.jobId) as {
          readonly id: Id<"rsv">
          readonly job_id: Id<"job"> | null
          readonly user_id: Id<"usr"> | null
          readonly api_key_id: Id<"key"> | null
          readonly task: "answer.plan"
          readonly micros: number
          readonly created_at: string
          readonly expires_at: string
        },
    )
    await h.writer.write((db) => {
      db.prepare(
        `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
         values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
      ).run(wsId, h.container.idGen.next("dsp"), cnvSettled.id, turnSettled.id, turnSettled.askId, turnSettled.jobId, settledRsv.id, settledRsv.micros, nowIso)
    })
    const settledObj: UsageReservation = {
      id: settledRsv.id,
      workspaceId: wsId,
      jobId: settledRsv.job_id,
      userId: settledRsv.user_id,
      apiKeyId: settledRsv.api_key_id,
      task: settledRsv.task,
      micros: settledRsv.micros,
      createdAt: settledRsv.created_at,
      expiresAt: settledRsv.expires_at,
    }
    await h.container.usageMeter.settle(
      settledObj,
      makeReconcileCall({ idGen: h.container.idGen, rsv: settledObj, costMicros: 15_000, createdAt: nowIso }),
    )
    await h.writer.write((db) => {
      db.prepare("update job set state = 'failed', finished_at = ? where workspace_id = ? and id = ?").run(
        nowIso, wsId, turnSettled.jobId,
      )
    })
    await repairStrandedChatState(h.writer, { now: () => new Date(nowIso) })

    // Only the 15,000 settled ledger cost counts (NOT 15,000 + 50,000 quarantine!)
    expect(h.container.services.chat?.getCapabilities(apiPrincipalC).limits.remainingPrincipalMicros).toBe(65_000)
    expect(h.container.services.chat?.getCapabilities(apiPrincipalC).ready).toBe(true)
    const dspState = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state from conversation_dispatch where workspace_id = ? and reservation_id = ?")
          .get(wsId, settledRsv.id) as { readonly state: string },
    )
    expect(dspState.state).toBe("settled")
  })

  it("recomputes surviving turn and conversation settled_cost_micros on late settle after quarantine and prevents double-charge on expired/released-before-settle crash", async (ctx) => {
    let nowMs = new Date(START_ISO).getTime()
    const clock = { now: () => new Date(nowMs) }
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { clock, role: "worker" },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })
    const keySurv = h.container.idGen.next("key")
    const keyExp = h.container.idGen.next("key")
    const pSurv: ApiKeyPrincipal = {
      kind: "apiKey", keyId: keySurv, userId: h.principal.userId, workspaceId: wsId, role: "owner", scopes: new Set(["ask", "read", "write"]),
    }
    const pExp: ApiKeyPrincipal = {
      kind: "apiKey", keyId: keyExp, userId: h.principal.userId, workspaceId: wsId, role: "owner", scopes: new Set(["ask", "read", "write"]),
    }
    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'api_key', ?, 'day', 80000, 'block'), (?, 'api_key', ?, 'day', 80000, 'block')",
      ).run(wsId, keySurv, wsId, keyExp)
    })

    // Sub-case A: surviving turn quarantined by stop/reap, then late settle arrives -> surviving turn & conversation summary report settled 22,000 and quarantined 0
    const cnvSurv = await h.container.services.conversations?.create(
      pSurv,
      { sources: [{ documentId: docId, documentVersionId: dvId }] },
      "req-surv-cnv",
    )
    if (!cnvSurv) throw new Error("Expected cnvSurv")
    const turnSurv = await h.container.services.conversations?.appendTurn(pSurv, {
      conversationId: cnvSurv.id,
      input: { question: "Surviving turn late settle" },
      requestId: "req-surv-trn",
      source: "api",
    })
    if (!turnSurv) throw new Error("Expected turnSurv")
    const survRsv = h.writer.readOnly(
      (db) =>
        db
          .prepare("select id, job_id, user_id, api_key_id, task, micros, created_at, expires_at from usage_reservation where workspace_id = ? and job_id = ? limit 1")
          .get(wsId, turnSurv.jobId) as {
          readonly id: Id<"rsv">; readonly job_id: Id<"job"> | null; readonly user_id: Id<"usr"> | null; readonly api_key_id: Id<"key"> | null
          readonly task: "answer.plan"; readonly micros: number; readonly created_at: string; readonly expires_at: string
        },
    )
    await h.writer.write((db) => {
      db.prepare(
        `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
         values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
      ).run(wsId, h.container.idGen.next("dsp"), cnvSurv.id, turnSurv.id, turnSurv.askId, turnSurv.jobId, survRsv.id, survRsv.micros, START_ISO)
      reconcileTerminalAskJobInDb(db, {
        workspaceId: wsId, jobId: turnSurv.jobId, terminalJobState: "canceled", nowIso: START_ISO,
        errorCode: "canceled_by_user", errorMessage: "Stopped while in-flight",
      })
    })
    const survObj: UsageReservation = {
      id: survRsv.id, workspaceId: wsId, jobId: survRsv.job_id, userId: survRsv.user_id, apiKeyId: survRsv.api_key_id,
      task: survRsv.task, micros: survRsv.micros, createdAt: survRsv.created_at, expiresAt: survRsv.expires_at,
    }
    await h.container.usageMeter.settle(
      survObj,
      makeReconcileCall({ idGen: h.container.idGen, rsv: survObj, costMicros: 22_000, createdAt: START_ISO }),
    )
    const detail = h.container.services.conversations?.get(pSurv, cnvSurv.id, {})
    expect(detail?.totalQuarantinedMicros).toBe(0)
    expect(detail?.totalSettledCostMicros).toBe(22_000)
    expect(detail?.turns[0]?.cost).toEqual({
      settledMicros: 22_000,
      quarantinedMicros: 0,
      reconciliationState: "reconciled",
      turnLimitMicros: 80_000,
      threadLimitMicros: 80_000,
    })
    expect(h.container.services.chat?.getCapabilities(pSurv).limits.remainingPrincipalMicros).toBe(58_000)

    // Sub-case B: reservation expires/releases via reapExpired BEFORE late settle + crash before onDispatchOutcome -> must NOT double-charge
    const cnvExp = await h.container.services.conversations?.create(
      pExp,
      { sources: [{ documentId: docId, documentVersionId: dvId }] },
      "req-exp-cnv",
    )
    if (!cnvExp) throw new Error("Expected cnvExp")
    const turnExp = await h.container.services.conversations?.appendTurn(pExp, {
      conversationId: cnvExp.id,
      input: { question: "Expired hold settled before crash" },
      requestId: "req-exp-trn",
      source: "api",
    })
    if (!turnExp) throw new Error("Expected turnExp")
    const expRsv = h.writer.readOnly(
      (db) =>
        db
          .prepare("select id, job_id, user_id, api_key_id, task, micros, created_at, expires_at from usage_reservation where workspace_id = ? and job_id = ? limit 1")
          .get(wsId, turnExp.jobId) as {
          readonly id: Id<"rsv">; readonly job_id: Id<"job"> | null; readonly user_id: Id<"usr"> | null; readonly api_key_id: Id<"key"> | null
          readonly task: "answer.plan"; readonly micros: number; readonly created_at: string; readonly expires_at: string
        },
    )
    await h.writer.write((db) => {
      db.prepare(
        `insert into conversation_dispatch (workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id, task, attempt_no, reserved_micros, state, started_at)
         values (?, ?, ?, ?, ?, ?, ?, 'answer.plan', 1, ?, 'dispatched', ?)`,
      ).run(wsId, h.container.idGen.next("dsp"), cnvExp.id, turnExp.id, turnExp.askId, turnExp.jobId, expRsv.id, expRsv.micros, START_ISO)
    })
    nowMs += 10 * 60_000
    await h.container.usageMeter.reapExpired()
    const expObj: UsageReservation = {
      id: expRsv.id, workspaceId: wsId, jobId: expRsv.job_id, userId: expRsv.user_id, apiKeyId: expRsv.api_key_id,
      task: expRsv.task, micros: expRsv.micros, createdAt: expRsv.created_at, expiresAt: expRsv.expires_at,
    }
    const afterTtlIso = clock.now().toISOString()
    await h.container.usageMeter.settle(
      expObj,
      makeReconcileCall({ idGen: h.container.idGen, rsv: expObj, costMicros: 18_000, createdAt: afterTtlIso }),
    )
    await h.writer.write((db) => {
      db.prepare("update job set state = 'failed', finished_at = ? where workspace_id = ? and id = ?").run(afterTtlIso, wsId, turnExp.jobId)
    })
    await repairStrandedChatState(h.writer, clock)

    expect(h.container.services.chat?.getCapabilities(pExp).limits.remainingPrincipalMicros).toBe(62_000)
    const expDsp = h.writer.readOnly(
      (db) => db.prepare("select state from conversation_dispatch where workspace_id = ? and reservation_id = ?").get(wsId, expRsv.id) as { readonly state: string },
    )
    expect(expDsp.state).toBe("settled")
  })
})
