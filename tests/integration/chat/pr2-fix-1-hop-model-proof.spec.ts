import { describe, expect, it } from "vitest"

import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { RetryableAttemptError } from "../../../core/application/ask/attempts"
import type { Id, IdGen } from "../../../core/domain/ids"
import { askHarness } from "../ask/helpers"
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
  const pdfSha = "5".repeat(64)
  await writer.write((db) => {
    db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(
      wsId, srcId, NOW,
    )
    db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)").run(
      wsId, pdfSha, pdfSha, NOW,
    )
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'hop-proof.pdf', 'Hop Proof Doc', ?)").run(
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

describe("PR2 fix 1: per-hop actual model approval pre-send for Chat (and standalone fallback preservation)", () => {
  it("blocks unproven fallback model on answer.plan pre-send, releases reservations, and rejects tampered model decision", async (ctx) => {
    const dispatched: { readonly task: string; readonly model: string }[] = []
    const transport = createFakeGatewayTransport((req) => {
      dispatched.push({ task: req.task, model: req.model })
      return modelOutcome({ invalid: true }, { model: req.model })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const { docId, dvId } = await seedDoc(h.writer, { wsId: h.principal.workspaceId, idGen: h.container.idGen })
    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Test unproven plan fallback rejection" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: string }
    await drainWorkerJobs(h.container)

    expect(dispatched).toEqual([{ task: "answer.plan", model: "google/gemini-2.5-flash-lite" }])
    const row = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state from conversation_turn where workspace_id = ? and id = ?")
          .get(h.principal.workspaceId, turn.id) as { readonly state: string },
    )
    expect(row.state).toBe("failed")
    const held = h.writer.readOnly((db) =>
      db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(h.principal.workspaceId),
    )
    expect(held).toEqual([])

    const planDecision = h.container.gateway.route({
      workspaceId: h.principal.workspaceId,
      jobId: null,
      task: "answer.plan",
      inputs: {},
      constraints: { privacy: "any", maxCostUsd: Number.MAX_VALUE },
    })
    const tamperedGate = h.container.services.chat?.verifyDispatchGate(h.principal, {
      task: "answer.plan",
      decision: { ...planDecision, model: "google/gemini-3.1-flash-lite" },
    })
    expect(tamperedGate?.ok).toBe(false)
    if (tamperedGate && !tamperedGate.ok) {
      expect(tamperedGate.code).toBe("missing_proof")
    }
  })

  it("permits same-model retry on the exact approved primary model for Chat plan and write", async (ctx) => {
    let planCalls = 0
    const dispatched: { readonly task: string; readonly model: string }[] = []
    const transport = createFakeGatewayTransport((req) => {
      dispatched.push({ task: req.task, model: req.model })
      if (req.task === "answer.plan") {
        planCalls += 1
        if (planCalls === 1) {
          throw new RetryableAttemptError(Object.assign(new Error("Transient 503"), { status: 503 }), "http_5xx", 0)
        }
        return modelOutcome({ requested: [], nextQuery: null }, { model: req.model })
      }
      return modelOutcome({ sentences: [] }, { model: req.model })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const { docId, dvId } = await seedDoc(h.writer, { wsId: h.principal.workspaceId, idGen: h.container.idGen })
    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Retry approved primary model" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: string }
    await drainWorkerJobs(h.container)

    expect(dispatched).toEqual([
      { task: "answer.plan", model: "google/gemini-2.5-flash-lite" },
      { task: "answer.plan", model: "google/gemini-2.5-flash-lite" },
      { task: "answer.write", model: "google/gemini-2.5-flash-lite" },
    ])
    const row = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state from conversation_turn where workspace_id = ? and id = ?")
          .get(h.principal.workspaceId, turn.id) as { readonly state: string },
    )
    expect(row.state).toBe("abstained")
  })

  it("preserves standalone Ask fallback behavior across primary and secondary models", async (ctx) => {
    const writeModels: string[] = []
    let writeCalls = 0
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null }, { model: req.model })
      writeCalls += 1
      writeModels.push(req.model)
      if (writeCalls === 1) return modelOutcome({ invalid: true }, { model: req.model })
      return modelOutcome({ sentences: [] }, { model: req.model })
    })
    const h = await askHarness(ctx, { overrides: { gatewayTransport: transport } })
    const created = await h.request("POST", "", { body: { question: "Standalone fallback check" } })
    expect(created.status).toBe(202)
    const { id } = (await created.json()) as { readonly id: string }
    await drainWorkerJobs(h.container)

    expect(new Set(writeModels).size).toBe(2)
    const ask = await h.get(id)
    expect(ask.state).toBe("abstained")
  })
})
