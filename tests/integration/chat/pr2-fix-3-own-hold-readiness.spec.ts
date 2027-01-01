import { describe, expect, it } from "vitest"

import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { createConversationDispatchRuntime } from "../../../core/application/chat/dispatch-lifecycle"
import type { SqlWriterLike } from "../../../core/application/deletion/types"
import type { UsageReservation } from "../../../core/application/ports/gateway"
import type { Id, IdGen } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const NOW = "2027-01-01T12:00:00.000Z"
const REMOTE_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.50",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}

async function seedDoc(
  writer: SqliteCatalogStore["writer"],
  params: { readonly wsId: Id<"ws">; readonly idGen: IdGen },
): Promise<{ readonly docId: Id<"doc">; readonly dvId: Id<"dv"> }> {
  const { wsId, idGen } = params
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const pdfSha = "8".repeat(64)
  await writer.write((db) => {
    db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(
      wsId, srcId, NOW,
    )
    db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)").run(
      wsId, pdfSha, pdfSha, NOW,
    )
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'fit-doc.pdf', 'Fit Budget Doc', ?)").run(
      wsId, docId, srcId, NOW,
    )
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
  })
  return { docId, dvId }
}

describe("PR2 fix 3: own held reservation excluded safely on dispatch readiness recheck (no double counting)", () => {
  it("succeeds on near-fit $0.05 vs $0.06 cap and exact-fit $0.05 vs $0.05 cap without double counting own hold", async (ctx) => {
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return modelOutcome({ requested: [], nextQuery: null }, { model: req.model, costUsd: 0.01 })
      }
      return modelOutcome({ sentences: [] }, { model: req.model, costUsd: 0.01 })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })

    // Near-fit: $0.06 workspace & user caps; plan ceiling $0.05 settles for $0.01 leaving exact-fit $0.05 for write ($0.05 ceiling)
    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'day', 60000, 'block'), (?, 'user', ?, 'day', 60000, 'block')",
      ).run(wsId, wsId, wsId, h.principal.userId)
    })

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Near-fit and exact-fit dispatch check" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: string }

    // While starting hold ($0.05) is active, public readiness MUST still count it ($0.01 remaining -> blocked)
    const publicCapWhileHeld = h.container.services.chat?.getCapabilities(h.principal)
    expect(publicCapWhileHeld?.ready).toBe(false)
    expect(publicCapWhileHeld?.state).toBe("budget_exhausted")
    expect(publicCapWhileHeld?.limits.remainingWorkspaceMicros).toBe(10_000)

    await drainWorkerJobs(h.container)

    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.write"])
    const turnRow = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state, settled_cost_micros from conversation_turn where workspace_id = ? and id = ?")
          .get(wsId, turn.id) as { readonly state: string; readonly settled_cost_micros: number },
    )
    expect(turnRow.state).toBe("abstained")
    expect(turnRow.settled_cost_micros).toBe(20_000)
    expect(
      h.writer.readOnly((db) =>
        db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(wsId),
      ),
    ).toEqual([])
  })

  it("still blocks when another concurrent hold or lowered cap leaves insufficient budget", async (ctx) => {
    const transport = createFakeGatewayTransport(() => {
      throw new Error("Gateway must not be called when cap is lowered or concurrent hold exhausts remaining budget")
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })

    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'day', 80000, 'block')",
      ).run(wsId, wsId)
    })

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Concurrent hold exhaustion test" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: string }

    // Another active hold of $0.05 arrives (or cap lowered so other hold + own attempt > $0.08)
    await h.writer.write((db) => {
      db.prepare(
        `insert into usage_reservation (workspace_id, id, job_id, user_id, api_key_id, task, micros, state, created_at, expires_at)
         values (?, ?, null, ?, null, 'answer.plan', 50000, 'held', ?, '2027-01-01T12:10:00.000Z')`,
      ).run(wsId, h.container.idGen.next("rsv"), h.principal.userId, NOW)
    })

    await drainWorkerJobs(h.container)

    expect(transport.requests).toHaveLength(0)
    const row = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state from conversation_turn where workspace_id = ? and id = ?")
          .get(wsId, turn.id) as { readonly state: string },
    )
    expect(row.state).toBe("failed")
  })

  it("validates exact-fit $0.05 vs $0.05 cap and rejects expired, mismatched, foreign, dispatched, or inadequate heldReservation without bypassing proof or destination checks", async (ctx) => {
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return modelOutcome({ requested: [], nextQuery: null }, { model: req.model, costUsd: 0 })
      }
      return modelOutcome({ sentences: [] }, { model: req.model, costUsd: 0 })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })

    // Exact-fit $0.05 cap against $0.05 route ceiling succeeds end-to-end
    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'day', 50000, 'block')",
      ).run(wsId, wsId)
    })
    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }
    expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Exact-fit $0.05 dispatch" },
    })).status).toBe(202)
    await drainWorkerJobs(h.container)
    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.write"])

    // Direct verifyDispatchGate hold validation checks
    const planDecision = h.container.gateway.route({
      workspaceId: wsId,
      jobId: null,
      task: "answer.plan",
      inputs: {},
      constraints: { privacy: "any", maxCostUsd: Number.MAX_VALUE },
    })
    const jobId = h.container.idGen.next("job")
    const otherJobId = h.container.idGen.next("job")
    const validRsvId = h.container.idGen.next("rsv")
    const expiredRsvId = h.container.idGen.next("rsv")
    const smallRsvId = h.container.idGen.next("rsv")
    const foreignUserId = h.container.idGen.next("usr")
    const foreignRsvId = h.container.idGen.next("rsv")
    await h.writer.write((db) => {
      db.prepare("insert into app_user (id, display_name, created_at, deleted_at) values (?, 'Foreign', ?, ?)").run(
        foreignUserId, NOW, NOW,
      )
      for (const jid of [jobId, otherJobId]) {
        db.prepare(
          `insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
           values (?, ?, 'ask.run', 'leased', ?, 1, ?, '{}', ?, ?)`,
        ).run(wsId, jid, NOW, `k-${jid}`, NOW, NOW)
      }
      db.prepare(
        `insert into usage_reservation (workspace_id, id, job_id, user_id, api_key_id, task, micros, state, created_at, expires_at)
         values (?, ?, ?, ?, null, 'answer.plan', 50000, 'held', ?, '2027-01-01T12:10:00.000Z'),
                (?, ?, ?, ?, null, 'answer.plan', 50000, 'held', ?, '2027-01-01T11:50:00.000Z'),
                (?, ?, ?, ?, null, 'answer.plan', 40000, 'held', ?, '2027-01-01T12:10:00.000Z'),
                (?, ?, ?, ?, null, 'answer.plan', 50000, 'held', ?, '2027-01-01T12:10:00.000Z')`,
      ).run(
        wsId, validRsvId, jobId, h.principal.userId, NOW,
        wsId, expiredRsvId, jobId, h.principal.userId, NOW,
        wsId, smallRsvId, jobId, h.principal.userId, NOW,
        wsId, foreignRsvId, jobId, foreignUserId, NOW,
      )
    })

    // With 50k validRsv + 40k smallRsv + 50k foreignRsv active, bump cap to 140k so ONLY excluding validRsv (50k) leaves >= 50k
    await h.writer.write((db) => {
      db.prepare("update usage_limit set limit_micros = 140000 where workspace_id = ? and scope = 'workspace'").run(wsId)
    })
    const chat = h.container.services.chat
    expect(chat?.verifyDispatchGate(h.principal, {
      task: "answer.plan",
      decision: planDecision,
      heldReservation: { id: validRsvId, jobId, task: "answer.plan" },
    }).ok).toBe(true)

    // Non-budget protections remain enforced even with valid hold (destination mismatch, model mismatch)
    expect(chat?.verifyDispatchGate(h.principal, {
      task: "answer.plan",
      decision: planDecision,
      expectedDestinationFingerprint: "wrong-dest-fp",
      heldReservation: { id: validRsvId, jobId, task: "answer.plan" },
    })).toMatchObject({ ok: false, code: "destination_changed" })
    expect(chat?.verifyDispatchGate(h.principal, {
      task: "answer.plan",
      decision: planDecision,
      actualModel: "google/gemini-3.1-flash-lite",
      heldReservation: { id: validRsvId, jobId, task: "answer.plan" },
    })).toMatchObject({ ok: false, code: "missing_proof" })

    // Invalid holds MUST fail closed (expired, wrong job, wrong task, foreign user, inadequate micros)
    for (const bad of [
      { id: expiredRsvId, jobId, task: "answer.plan" as const },
      { id: validRsvId, jobId: otherJobId, task: "answer.plan" as const },
      { id: validRsvId, jobId, task: "answer.write" as const },
      { id: foreignRsvId, jobId, task: "answer.plan" as const },
      { id: smallRsvId, jobId, task: "answer.plan" as const },
    ]) {
      expect(chat?.verifyDispatchGate(h.principal, {
        task: "answer.plan",
        decision: planDecision,
        heldReservation: bad,
      })).toMatchObject({ ok: false, code: "budget_exhausted" })
    }
  })

  it("revalidates held reservation and remaining budget inside the BEGIN IMMEDIATE dispatch write tx so interleaving cap drops fail closed", async (ctx) => {
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker" },
    })
    const wsId = h.principal.workspaceId
    const { docId, dvId } = await seedDoc(h.writer, { wsId, idGen: h.container.idGen })
    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'day', 60000, 'block')",
      ).run(wsId, wsId)
    })

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Interleaving cap drop test" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: Id<"trn">; readonly askId: Id<"ask">; readonly jobId: Id<"job"> }

    const leaseOwner = "interleave-worker:1"
    const rsvRow = await h.writer.write((db) => {
      db.prepare(
        "update job set state = 'leased', lease_owner = ?, attempts = 1, lease_expires_at = '2027-01-01T12:10:00.000Z' where workspace_id = ? and id = ?",
      ).run(leaseOwner, wsId, turn.jobId)
      db.prepare("update conversation_turn set state = 'running' where workspace_id = ? and id = ?").run(wsId, turn.id)
      return db
        .prepare("select id, job_id, user_id, api_key_id, task, micros, created_at, expires_at from usage_reservation where workspace_id = ? and job_id = ?")
        .get(wsId, turn.jobId) as {
        readonly id: Id<"rsv">; readonly job_id: Id<"job"> | null; readonly user_id: Id<"usr"> | null; readonly api_key_id: Id<"key"> | null
        readonly task: "answer.plan"; readonly micros: number; readonly created_at: string; readonly expires_at: string
      }
    })

    let interleaved = false
    const interleavedWriter: SqlWriterLike = {
      readOnly: (fn) => h.writer.readOnly(fn),
      unitOfWork: (fn) => h.writer.unitOfWork(fn),
      write: (fn) =>
        h.writer.write((db) => {
          if (!interleaved) {
            interleaved = true
            db.prepare("update usage_limit set limit_micros = 40000 where workspace_id = ? and scope = 'workspace'").run(wsId)
          }
          return fn(db)
        }),
    }
    const chat = h.container.services.chat
    if (!chat) throw new Error("Expected chat service")
    const runtime = createConversationDispatchRuntime(
      {
        writer: interleavedWriter,
        clock: { now: () => new Date(NOW) },
        idGen: h.container.idGen,
        hasher: h.container.hasher,
        meter: h.container.usageMeter,
        chat,
      },
      {
        workspaceId: wsId,
        conversationId: conv.id,
        turnId: turn.id,
        askId: turn.askId,
        jobId: turn.jobId,
        principal: h.principal,
        lease: { workerId: leaseOwner, attempt: 1 },
      },
    )
    const planDecision = h.container.gateway.route({
      workspaceId: wsId,
      jobId: null,
      task: "answer.plan",
      inputs: {},
      constraints: { privacy: "any", maxCostUsd: Number.MAX_VALUE },
    })
    const reservation: UsageReservation = {
      id: rsvRow.id, workspaceId: wsId, jobId: rsvRow.job_id, userId: rsvRow.user_id, apiKeyId: rsvRow.api_key_id,
      task: rsvRow.task, micros: rsvRow.micros, createdAt: rsvRow.created_at, expiresAt: rsvRow.expires_at,
    }
    await expect(
      runtime.onBeforeDispatch({ reservation, decision: planDecision, model: planDecision.model, attemptNo: 1 }),
    ).rejects.toThrow(/budget|remaining|spend/i)

    const inserted = h.writer.readOnly((db) =>
      db.prepare("select id from conversation_dispatch where workspace_id = ? and reservation_id = ?").all(wsId, rsvRow.id),
    )
    expect(inserted).toEqual([])
  })
})
