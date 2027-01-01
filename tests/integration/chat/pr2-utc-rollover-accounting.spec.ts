import { describe, expect, it } from "vitest"

import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { createConversationDispatchRuntime } from "../../../core/application/chat/dispatch-lifecycle"
import type { LocalUserPrincipal, Principal } from "../../../core/application/local/principal"
import { GatewayError } from "../../../core/application/ports/gateway"
import type { Id, IdGen } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

type ApiKeyPrincipal = Extract<Principal, { readonly kind: "apiKey" }>

const REMOTE_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "0.50",
}

async function seedPublishedDoc(
  writer: SqliteCatalogStore["writer"],
  params: { readonly wsId: Id<"ws">; readonly idGen: IdGen; readonly nowIso: string },
): Promise<{ readonly docId: Id<"doc">; readonly dvId: Id<"dv"> }> {
  const { wsId, idGen, nowIso } = params
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const pdfSha = "9".repeat(64)
  await writer.write((db) => {
    db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(
      wsId, srcId, nowIso,
    )
    db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)").run(
      wsId, pdfSha, pdfSha, nowIso,
    )
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'utc-rollover.pdf', 'UTC Rollover Doc', ?)").run(
      wsId, docId, srcId, nowIso,
    )
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, nowIso, nowIso)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
  })
  return { docId, dvId }
}

function makeApiPrincipal(params: {
  readonly keyId: Id<"key">
  readonly userId: Id<"usr">
  readonly workspaceId: Id<"ws">
}): ApiKeyPrincipal {
  return {
    kind: "apiKey",
    keyId: params.keyId,
    userId: params.userId,
    workspaceId: params.workspaceId,
    role: "owner",
    scopes: new Set(["ask", "read", "write"]),
  }
}

describe("PR2 UTC rollover accounting: attribute Chat holds to dispatch period atomically", () => {
  it("attributes pre-midnight admission to new UTC day on post-midnight dispatch while in-flight and after unknown outcome across workspace, user, and API key caps", async (ctx) => {
    let nowMs = new Date("2027-01-01T23:59:00.000Z").getTime()
    const clock = { now: () => new Date(nowMs) }

    let signalDispatched!: () => void
    const planDispatched = new Promise<void>((resolve) => {
      signalDispatched = resolve
    })
    let releaseTransport!: () => void
    const transportGate = new Promise<void>((resolve) => {
      releaseTransport = resolve
    })

    const transport = createFakeGatewayTransport(async () => {
      signalDispatched()
      await transportGate
      throw new GatewayError("gateway_timeout", "Simulated post-midnight disconnect")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { clock, role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const keyAId = h.container.idGen.next("key")
    const userBId = h.container.idGen.next("usr")
    const apiA = makeApiPrincipal({ keyId: keyAId, userId: h.principal.userId, workspaceId: wsId })
    const userB: LocalUserPrincipal = {
      kind: "user",
      userId: userBId,
      workspaceId: wsId,
      role: "editor",
      via: "local",
    }
    const { docId, dvId } = await seedPublishedDoc(h.writer, { wsId, idGen: h.container.idGen, nowIso: clock.now().toISOString() })

    await h.writer.write((db) => {
      db.prepare("insert into app_user (id, display_name, created_at, deleted_at) values (?, 'User B', ?, ?)").run(
        userBId, clock.now().toISOString(), clock.now().toISOString(),
      )
      db.prepare(
        `insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode)
         values (?, 'workspace', ?, 'day', 80000, 'block'),
                (?, 'user', ?, 'day', 80000, 'block'),
                (?, 'api_key', ?, 'day', 80000, 'block')`,
      ).run(wsId, wsId, wsId, h.principal.userId, wsId, keyAId)
    })

    const convSvc = h.container.services.conversations
    if (!convSvc) throw new Error("Expected conversation service")
    const cnv1 = await convSvc.create(apiA, { sources: [{ documentId: docId, documentVersionId: dvId }] }, "req-day-c1")
    const cnv2 = await convSvc.create(apiA, { sources: [{ documentId: docId, documentVersionId: dvId }] }, "req-day-c2")

    // Admit Turn 1 BEFORE UTC midnight (23:59Z)
    await convSvc.appendTurn(apiA, {
      conversationId: cnv1.id,
      input: { question: "Admitted before midnight, dispatched after" },
      requestId: "req-day-t1",
      source: "api",
    })

    // Cross ordinary UTC day boundary to 2027-01-02T00:01:00Z before worker dispatch
    nowMs = new Date("2027-01-02T00:01:00.000Z").getTime()
    const drainPromise = drainWorkerJobs(h.container)
    await planDispatched

    // 1. While IN-FLIGHT on Jan 2, hold MUST be counted in Jan 2 across workspace, user, and API key (no double count: 80k - 50k = 30k)
    const inFlightCapA = h.container.services.chat?.getCapabilities(apiA)
    expect(inFlightCapA?.ready).toBe(false)
    expect(inFlightCapA?.state).toBe("budget_exhausted")
    expect(inFlightCapA?.limits.remainingWorkspaceMicros).toBe(30_000)
    expect(inFlightCapA?.limits.remainingPrincipalMicros).toBe(30_000)

    const inFlightCapUserA = h.container.services.chat?.getCapabilities(h.principal)
    expect(inFlightCapUserA?.limits.remainingWorkspaceMicros).toBe(30_000)
    expect(inFlightCapUserA?.limits.remainingPrincipalMicros).toBe(30_000)

    const inFlightCapB = h.container.services.chat?.getCapabilities(userB)
    expect(inFlightCapB?.ready).toBe(false)
    expect(inFlightCapB?.limits.remainingWorkspaceMicros).toBe(30_000)

    await expect(
      convSvc.appendTurn(apiA, {
        conversationId: cnv2.id,
        input: { question: "Cross-thread while in-flight on new UTC day" },
        requestId: "req-day-t2-inflight",
        source: "api",
      }),
    ).rejects.toMatchObject({ status: 429, code: "budget_exhausted" })

    const inFlightReserve = await h.container.usageMeter.reserve(apiA, null, "answer.plan", 50_000)
    expect(inFlightReserve).toMatchObject({ ok: false, reason: "cap", remainingMicros: 30_000 })

    // 2. Unknown outcome after midnight MUST keep counting in Jan 2 (NOT Jan 1!)
    releaseTransport()
    await drainPromise

    expect(transport.requests).toHaveLength(1)
    const qRow = h.writer.readOnly(
      (db) =>
        db
          .prepare("select created_at, micros, state from usage_quarantine where workspace_id = ?")
          .get(wsId) as { readonly created_at: string; readonly micros: number; readonly state: string } | undefined,
    )
    expect(qRow).toEqual({ created_at: "2027-01-02T00:01:00.000Z", micros: 50_000, state: "quarantined" })

    const postUnknownCapA = h.container.services.chat?.getCapabilities(apiA)
    expect(postUnknownCapA?.ready).toBe(false)
    expect(postUnknownCapA?.limits.remainingWorkspaceMicros).toBe(30_000)
    expect(postUnknownCapA?.limits.remainingPrincipalMicros).toBe(30_000)

    await expect(
      convSvc.appendTurn(apiA, {
        conversationId: cnv2.id,
        input: { question: "Cross-thread after unknown outcome on new UTC day" },
        requestId: "req-day-t2-after",
        source: "api",
      }),
    ).rejects.toMatchObject({ status: 429, code: "budget_exhausted" })

    const postUnknownReserveB = await h.container.usageMeter.reserve(userB, null, "answer.plan", 50_000)
    expect(postUnknownReserveB).toMatchObject({ ok: false, reason: "cap", remainingMicros: 30_000 })
  })

  it("attributes month-boundary rollover and delayed reserve->dispatch holds to new UTC month while keeping lease and model proof protections", async (ctx) => {
    let nowMs = new Date("2027-01-31T23:59:00.000Z").getTime()
    const clock = { now: () => new Date(nowMs) }
    const transport = createFakeGatewayTransport(() => {
      throw new GatewayError("gateway_timeout", "Month boundary disconnect")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { clock, role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const keyAId = h.container.idGen.next("key")
    const keyBId = h.container.idGen.next("key")
    const apiA = makeApiPrincipal({ keyId: keyAId, userId: h.principal.userId, workspaceId: wsId })
    const apiB = makeApiPrincipal({ keyId: keyBId, userId: h.principal.userId, workspaceId: wsId })
    const { docId, dvId } = await seedPublishedDoc(h.writer, { wsId, idGen: h.container.idGen, nowIso: clock.now().toISOString() })

    await h.writer.write((db) => {
      db.prepare(
        `insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode)
         values (?, 'workspace', ?, 'month', 130000, 'block'),
                (?, 'api_key', ?, 'month', 80000, 'block'),
                (?, 'api_key', ?, 'month', 80000, 'block')`,
      ).run(wsId, wsId, wsId, keyAId, wsId, keyBId)
    })

    const convSvc = h.container.services.conversations
    if (!convSvc) throw new Error("Expected conversation service")
    const cnv1 = await convSvc.create(apiA, { sources: [{ documentId: docId, documentVersionId: dvId }] }, "req-mo-c1")
    await convSvc.appendTurn(apiA, {
      conversationId: cnv1.id,
      input: { question: "Admitted Jan 31 23:59Z, dispatched Feb 1 00:01Z" },
      requestId: "req-mo-t1",
      source: "api",
    })

    // Cross UTC month boundary (Jan 31 -> Feb 1)
    nowMs = new Date("2027-02-01T00:01:00.000Z").getTime()
    await drainWorkerJobs(h.container)

    const febCapA = h.container.services.chat?.getCapabilities(apiA)
    expect(febCapA?.ready).toBe(false)
    expect(febCapA?.limits.remainingWorkspaceMicros).toBe(80_000)
    expect(febCapA?.limits.remainingPrincipalMicros).toBe(30_000)

    // Delayed reserve->dispatch on answer.write across UTC month boundary (reserved Jan 31 23:59:30Z, dispatched Feb 1 00:01:30Z)
    const cnv2 = await convSvc.create(apiB, { sources: [{ documentId: docId, documentVersionId: dvId }] }, "req-mo-c2")
    nowMs = new Date("2027-01-31T23:59:30.000Z").getTime()
    const turn2 = await convSvc.appendTurn(apiB, {
      conversationId: cnv2.id,
      input: { question: "Delayed write reserve across month boundary" },
      requestId: "req-mo-t2",
      source: "api",
    })
    const leaseOwner = "rollover-worker"
    await h.writer.write((db) => {
      db.prepare("update usage_reservation set state = 'released' where workspace_id = ? and job_id = ? and task = 'answer.plan'").run(
        wsId, turn2.jobId,
      )
      db.prepare(
        "update job set state = 'leased', lease_owner = ?, attempts = 1, lease_expires_at = '2027-02-01T00:10:00.000Z' where workspace_id = ? and id = ?",
      ).run(leaseOwner, wsId, turn2.jobId)
      db.prepare("update conversation_turn set state = 'running' where workspace_id = ? and id = ?").run(wsId, turn2.id)
    })
    const writeRsv = await h.container.usageMeter.reserve(apiB, turn2.jobId, "answer.write", 50_000)
    if (!writeRsv.ok) throw new Error("Expected write reservation granted")

    const chat = h.container.services.chat
    if (!chat) throw new Error("Expected chat service")
    const runtime = createConversationDispatchRuntime(
      { writer: h.writer, clock, idGen: h.container.idGen, hasher: h.container.hasher, meter: h.container.usageMeter, chat },
      {
        workspaceId: wsId,
        conversationId: cnv2.id,
        turnId: turn2.id,
        askId: turn2.askId,
        jobId: turn2.jobId,
        principal: apiB,
        lease: { workerId: leaseOwner, attempt: 1 },
      },
    )
    const writeDecision = h.container.gateway.route({
      workspaceId: wsId,
      jobId: turn2.jobId,
      task: "answer.write",
      inputs: {},
      constraints: { privacy: "any", maxCostUsd: Number.MAX_VALUE },
    })

    nowMs = new Date("2027-02-01T00:01:30.000Z").getTime()
    // Unproven fallback model MUST still fail closed across rollover without mutating created_at or inserting dispatch
    await expect(
      runtime.onBeforeDispatch({
        reservation: writeRsv.reservation,
        decision: writeDecision,
        model: "google/gemini-3.1-flash-lite",
        attemptNo: 1,
      }),
    ).rejects.toThrow(/lacks exact gate proof/i)
    expect(
      h.writer.readOnly(
        (db) =>
          (db.prepare("select created_at from usage_reservation where workspace_id = ? and id = ?").get(wsId, writeRsv.reservation.id) as { readonly created_at: string })
            .created_at,
      ),
    ).toBe("2027-01-31T23:59:30.000Z")

    // Approved primary model attributes hold to Feb 1 atomically in same write tx -> workspace drops 80k -> 30k, apiB drops 80k -> 30k
    await runtime.onBeforeDispatch({
      reservation: writeRsv.reservation,
      decision: writeDecision,
      model: writeDecision.model,
      attemptNo: 1,
    })
    expect(
      h.writer.readOnly(
        (db) =>
          (db.prepare("select created_at from usage_reservation where workspace_id = ? and id = ?").get(wsId, writeRsv.reservation.id) as { readonly created_at: string })
            .created_at,
      ),
    ).toBe("2027-02-01T00:01:30.000Z")
    const febCapB = h.container.services.chat?.getCapabilities(apiB)
    expect(febCapB?.ready).toBe(false)
    expect(febCapB?.limits.remainingWorkspaceMicros).toBe(30_000)
    expect(febCapB?.limits.remainingPrincipalMicros).toBe(30_000)
  })

  it("denies pre-midnight turn before any gateway send when the new UTC period cap is already consumed after midnight", async (ctx) => {
    let nowMs = new Date("2027-01-31T23:59:00.000Z").getTime()
    const clock = { now: () => new Date(nowMs) }
    const transport = createFakeGatewayTransport(() => {
      throw new Error("Gateway must not be called when new UTC period cap is already exhausted")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { clock, role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedPublishedDoc(h.writer, { wsId, idGen: h.container.idGen, nowIso: clock.now().toISOString() })

    await h.writer.write((db) => {
      db.prepare(
        `insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode)
         values (?, 'workspace', ?, 'day', 80000, 'block'),
                (?, 'workspace', ?, 'month', 80000, 'block')`,
      ).run(wsId, wsId, wsId, wsId)
    })

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Admitted with plenty of Jan 31 budget" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: Id<"trn"> }

    // Advance to Feb 1 and consume 50,000 of Feb 1's 80,000 cap (only 30,000 left < 50,000 required!)
    nowMs = new Date("2027-02-01T00:01:00.000Z").getTime()
    await h.writer.write((db) => {
      db.prepare(
        `insert into usage_ledger (
           workspace_id, id, user_id, api_key_id, job_id, ask_id, request_id, task, source,
           rule_table_version, rule_id, model_requested, model_actual, provider_actual, fallback_reason,
           input_tokens, output_tokens, images, audio_ms, latency_ms, cache_hit, cache_key,
           prompt_sha, schema_sha, cost_micros, cost_source, status, created_at
         ) values (?, ?, ?, null, null, null, 'feb-spend', 'answer.plan', 'api', 'tv1', 'r1', 'm', 'm', 'p', null, 10, 10, null, null, 5, 0, null, null, null, 50000, 'provider', 'ok', ?)`,
      ).run(wsId, h.container.idGen.next("ldg"), h.principal.userId, "2027-02-01T00:00:30.000Z")
    })

    await drainWorkerJobs(h.container)

    expect(transport.requests).toHaveLength(0)
    const turnRow = h.writer.readOnly(
      (db) => db.prepare("select state from conversation_turn where workspace_id = ? and id = ?").get(wsId, turn.id) as { readonly state: string },
    )
    expect(turnRow.state).toBe("failed")
    expect(
      h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(wsId)),
    ).toEqual([])
    expect(
      h.writer.readOnly((db) => db.prepare("select id from conversation_dispatch where workspace_id = ?").all(wsId)),
    ).toEqual([])

    // Also verify validated hold amount (60,000 > 50,000 route ceiling) cannot be attributed into a 55,000 remaining cap
    const conv2 = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }
    await h.writer.write((db) => {
      db.prepare("update usage_limit set limit_micros = 105000 where workspace_id = ?").run(wsId)
    })
    const turn2Res = await h.callApi("POST", `/v1/conversations/${conv2.id}/turns`, {
      body: { question: "Oversized hold vs 55k remaining" },
    })
    expect(turn2Res.status).toBe(202)
    const turn2 = (await turn2Res.json()) as { readonly id: Id<"trn">; readonly jobId: Id<"job"> }
    await h.writer.write((db) => {
      db.prepare("update usage_reservation set micros = 60000 where workspace_id = ? and job_id = ?").run(wsId, turn2.jobId)
    })
    await drainWorkerJobs(h.container)
    expect(transport.requests).toHaveLength(0)
    const turn2Row = h.writer.readOnly(
      (db) => db.prepare("select state from conversation_turn where workspace_id = ? and id = ?").get(wsId, turn2.id) as { readonly state: string },
    )
    expect(turn2Row.state).toBe("failed")
  })

  it("completes cleanly when a pre-midnight exact-fit admission rolls into a fresh UTC day and settles without double counting", async (ctx) => {
    let nowMs = new Date("2027-01-01T23:59:00.000Z").getTime()
    const clock = { now: () => new Date(nowMs) }
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return modelOutcome({ requested: [], nextQuery: null }, { model: req.model, costUsd: 0.01 })
      }
      return modelOutcome({ sentences: [] }, { model: req.model, costUsd: 0.01 })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { clock, role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedPublishedDoc(h.writer, { wsId, idGen: h.container.idGen, nowIso: clock.now().toISOString() })

    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'day', 80000, 'block')",
      ).run(wsId, wsId)
      db.prepare(
        `insert into usage_ledger (
           workspace_id, id, user_id, api_key_id, job_id, ask_id, request_id, task, source,
           rule_table_version, rule_id, model_requested, model_actual, provider_actual, fallback_reason,
           input_tokens, output_tokens, images, audio_ms, latency_ms, cache_hit, cache_key,
           prompt_sha, schema_sha, cost_micros, cost_source, status, created_at
         ) values (?, ?, ?, null, null, null, 'jan1-spend', 'answer.plan', 'api', 'tv1', 'r1', 'm', 'm', 'p', null, 10, 10, null, null, 5, 0, null, null, null, 30000, 'provider', 'ok', ?)`,
      ).run(wsId, h.container.idGen.next("ldg"), h.principal.userId, "2027-01-01T12:00:00.000Z")
    })

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Rollover positive completion" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: Id<"trn"> }

    nowMs = new Date("2027-01-02T00:01:00.000Z").getTime()
    await drainWorkerJobs(h.container)

    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.write"])
    const turnRow = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state, settled_cost_micros from conversation_turn where workspace_id = ? and id = ?")
          .get(wsId, turn.id) as { readonly state: string; readonly settled_cost_micros: number },
    )
    expect(turnRow).toEqual({ state: "abstained", settled_cost_micros: 20_000 })
    expect(h.container.services.chat?.getCapabilities(h.principal).limits.remainingWorkspaceMicros).toBe(60_000)
    expect(
      h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(wsId)),
    ).toEqual([])
  })
})
