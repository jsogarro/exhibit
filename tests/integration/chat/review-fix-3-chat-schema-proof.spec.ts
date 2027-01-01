import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { nodeHasher } from "../../../core/adapters/hash"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"
import type { RuleRow, RunSummary } from "../../../core/domain/ai/rule-table"
import { AnswerDraftSchema, ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { PlanSchema } from "../../../core/domain/answer/plan.schema"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { authHeaders, drainWorkerJobs, TEST_TOKEN } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeLocalAnswerRules, makeRemoteAnswerRules } from "./helpers"

const LEGACY_SHA = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(AnswerDraftSchema)))
const CHAT_SHA = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(ChatAnswerDraftSchema)))
const PLAN_SHA = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(PlanSchema)))
const NOW = "2027-01-01T12:00:00.000Z"

async function seedPublishedDoc(
  writer: SqliteCatalogStore["writer"],
  params: { readonly wsId: string; readonly idGen: { next: <K extends "src" | "doc" | "dv">(prefix: K) => `${K}_${string}` } },
) {
  const { wsId, idGen } = params
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const pdfSha = nodeHasher.sha256(`rf3-${docId}`)
  await writer.write((db) => {
    const seq = (
      db
        .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
        .get(wsId) as { readonly s: number }
    ).s
    db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 16, 'application/pdf', ?, ?)").run(
      wsId,
      pdfSha,
      pdfSha,
      NOW,
    )
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Seed', '{}', ?)").run(
      wsId,
      srcId,
      NOW,
    )
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'rf3.pdf', 'RF3 Doc', ?)").run(
      wsId,
      docId,
      srcId,
      NOW,
    )
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, 16, 1, 'published', ?, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, seq, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, has_text, status) values (?, ?, 1, 0, 'ok')").run(wsId, dvId)
  })
  return { docId, dvId }
}

describe("Review fix 3: ChatAnswerDraftSchema proof required at readiness, admission, and actual dispatch", () => {
  it("fails closed on Chat readiness, admission, and dispatch when only legacy AnswerDraftSchema is proved, while preserving standalone Ask", async (ctx) => {
    const observedWriteSchemas: string[] = []
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      const payload = req.payload as { readonly schemaSha?: string }
      if (payload.schemaSha) observedWriteSchemas.push(payload.schemaSha)
      return modelOutcome({ sentences: [] })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules(), writeSchemaMode: "legacy" },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    // 1. Chat readiness MUST fail closed with missing_proof
    const cap = h.container.services.chat?.getCapabilities(h.principal)
    expect(cap?.ready).toBe(false)
    expect(cap?.state).toBe("missing_proof")
    expect(cap?.proof.planVerified).toBe(true)
    expect(cap?.proof.writeVerified).toBe(false)

    // 2. Chat admission MUST reject with 503 and make zero gateway calls or reservations
    const { docId, dvId } = await seedPublishedDoc(h.writer, { wsId: h.principal.workspaceId, idGen: h.container.idGen })
    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: string }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Summarize inflation" },
    })
    expect(turnRes.status).toBe(503)
    expect(transport.requests).toHaveLength(0)
    expect(
      h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id = ?").all(h.principal.workspaceId)),
    ).toHaveLength(0)

    // 3. Direct Chat dispatch gate rejects CHAT_SHA, LEGACY_SHA, and omitted schemaSha
    const writeDecision = h.container.gateway.route({
      workspaceId: h.principal.workspaceId,
      task: "answer.write",
      inputs: {},
      constraints: { privacy: "local_only", maxCostUsd: Number.MAX_VALUE },
      jobId: null,
    })
    expect(h.container.services.chat?.resolveApprovedWriteSchema(writeDecision)).toBe("legacy")
    for (const schemaSha of [CHAT_SHA, LEGACY_SHA, undefined]) {
      const gate = h.container.services.chat?.verifyDispatchGate(h.principal, {
        task: "answer.write",
        decision: writeDecision,
        ...(schemaSha === undefined ? {} : { schemaSha }),
      })
      expect(gate?.ok).toBe(false)
      if (gate && !gate.ok) expect(gate.code).toBe("missing_proof")
    }

    // 4. Standalone Ask STILL succeeds with legacy AnswerDraftSchema proof
    const askRes = await h.callApi("POST", "/v1/asks", { body: { question: "Standalone legacy ask" } })
    expect(askRes.status).toBe(202)
    await drainWorkerJobs(h.container)
    expect(observedWriteSchemas).toEqual([LEGACY_SHA])
  })

  it("blocks actual Chat answer.write dispatch when runtime routing selects a rule proved only for legacy AnswerDraftSchema", async (ctx) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-rf3-recheck-"))
    ctx.onTestFinished(() => {
      rmSync(root, { recursive: true, force: true })
    })
    const cfgDir = path.join(root, "config")
    const runsDir = path.join(root, "eval", "runs")
    cpSync(path.join(process.cwd(), "config"), cfgDir, { recursive: true })
    mkdirSync(runsDir, { recursive: true })

    const rules: readonly RuleRow[] = [
      {
        id: "rf3-plan",
        task: "answer.plan",
        when: { capabilities: ["json_schema"], privacyAtLeast: "local_only" },
        model: "local/llama-3.2-vision",
        fallbacks: [],
        provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
        params: { temperature: 0, maxOutputTokens: 4096 },
        costCeilingUsd: 0,
        gate: { id: "AC-139", run: "eval-rf3-plan", result: "pass" },
      },
      {
        id: "rf3-write-chat-small",
        task: "answer.write",
        when: { capabilities: ["json_schema"], privacyAtLeast: "local_only", tokensBelow: 10 },
        model: "local/llama-3.2-vision",
        fallbacks: [],
        provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
        params: { temperature: 0, maxOutputTokens: 4096 },
        costCeilingUsd: 0,
        gate: { id: "AC-139", run: "eval-rf3-write-chat-small", result: "pass" },
      },
      {
        id: "rf3-write-legacy-large",
        task: "answer.write",
        when: { capabilities: ["json_schema"], privacyAtLeast: "local_only" },
        model: "local/llama-3.2-vision",
        fallbacks: [],
        provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
        params: { temperature: 0, maxOutputTokens: 4096 },
        costCeilingUsd: 0,
        gate: { id: "AC-139", run: "eval-rf3-write-legacy-large", result: "pass" },
      },
    ]
    const tableVersion = computeTableVersion(
      rules.map((r) => ({ ...r, rowVersion: computeRowVersion(r, nodeHasher) })),
      nodeHasher,
    )
    const planPromptSha = nodeHasher.sha256(readFileSync(path.join(cfgDir, "prompts", "answer-plan.md"), "utf8"))
    const writePromptSha = nodeHasher.sha256(readFileSync(path.join(cfgDir, "prompts", "answer-write.md"), "utf8"))
    const summaries: readonly RunSummary[] = [
      {
        schemaVersion: "cs.eval.run/1",
        runId: "eval-rf3-plan",
        gateId: "AC-139",
        task: "answer.plan",
        model: "local/llama-3.2-vision",
        provider: "local",
        tableVersion,
        promptSha256: planPromptSha,
        schemaSha256: PLAN_SHA,
        result: "pass",
        metrics: { schemaConformance: 1 },
        createdAt: NOW,
      },
      {
        schemaVersion: "cs.eval.run/1",
        runId: "eval-rf3-write-chat-small",
        gateId: "AC-139",
        task: "answer.write",
        model: "local/llama-3.2-vision",
        provider: "local",
        tableVersion,
        promptSha256: writePromptSha,
        schemaSha256: CHAT_SHA,
        result: "pass",
        metrics: { schemaConformance: 1 },
        createdAt: NOW,
      },
      {
        schemaVersion: "cs.eval.run/1",
        runId: "eval-rf3-write-legacy-large",
        gateId: "AC-139",
        task: "answer.write",
        model: "local/llama-3.2-vision",
        provider: "local",
        tableVersion,
        promptSha256: writePromptSha,
        schemaSha256: LEGACY_SHA,
        result: "pass",
        metrics: { schemaConformance: 1 },
        createdAt: NOW,
      },
    ]
    for (const s of summaries) {
      writeFileSync(path.join(runsDir, `${s.runId}.json`), JSON.stringify(s, null, 2))
    }
    writeFileSync(
      path.join(cfgDir, "routes", "routes-2027-01-01.1.json"),
      JSON.stringify(
        {
          schemaVersion: "cs.routes/1",
          date: "2027-01-01",
          catalogFile: "catalog-2026-12-26.json",
          pricesFile: "prices-2026-12-26.json",
          rules,
        },
        null,
        2,
      ),
    )

    const dataRoot = path.join(root, "data")
    const clock = { now: () => new Date(NOW) }
    await prepareDataRoot(dataRoot, { clock, migrationsDir: path.join(process.cwd(), "migrations") })
    const { config } = loadConfig({
      CS_DATA_ROOT: dataRoot,
      CS_CONFIG_DIR: cfgDir,
      CS_PRIVACY_LEVEL: "local_only",
      CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
    })
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      throw new Error("answer.write must not be dispatched when actual selected rule only has legacy proof")
    })
    const container = compose(config, { clock, role: "worker", gatewayTransport: transport })
    ctx.onTestFinished(() => container.close())
    const principal = await container.localPrincipal.getLocalPrincipal()
    const writer = (container.catalog as SqliteCatalogStore).writer
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, container, port: "3000", getLocalToken: () => TEST_TOKEN })

    // Readiness + admission pass via rf3-write-chat-small (tokensBelow: 10, inputs: {})
    expect(container.services.chat?.getCapabilities(principal).ready).toBe(true)

    const { docId, dvId } = await seedPublishedDoc(writer, { wsId: principal.workspaceId, idGen: container.idGen })
    const conv = (await (
      await dispatch(
        new Request("http://127.0.0.1:3000/v1/conversations", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
          body: JSON.stringify({ sources: [{ documentId: docId, documentVersionId: dvId }] }),
        }),
      )
    ).json()) as { readonly id: string }
    const turnRes = await dispatch(
      new Request(`http://127.0.0.1:3000/v1/conversations/${conv.id}/turns`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
        body: JSON.stringify({ question: "Summarize inflation trends in detail across this report." }),
      }),
    )
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: string }

    await drainWorkerJobs(container)

    // answer.plan ran, but actual answer.write routed to rf3-write-legacy-large and was blocked BEFORE gateway dispatch
    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan"])
    const turnState = writer.readOnly(
      (db) =>
        db
          .prepare("select state, error_code from conversation_turn where workspace_id = ? and id = ?")
          .get(principal.workspaceId, turn.id) as { state: string; error_code: string | null },
    )
    expect(turnState.state).toBe("failed")
  })

  it("rejects unproven fallback hop pre-send for Chat answer.write, keeps exact approved primary payload, and releases hop reservations", async (ctx) => {
    const writeAttempts: { readonly model: string; readonly schemaSha?: string }[] = []
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      const payload = req.payload as { readonly schemaSha?: string }
      writeAttempts.push({ model: req.model, schemaSha: payload.schemaSha })
      return modelOutcome({ invalid: true }, { model: req.model })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules(), writeSchemaMode: "chat" },
      config: {
        OPENROUTER_API_KEY: "test-placeholder-token-1234",
        CS_CHAT_MAX_USD_PER_TURN: "0.50",
        CS_CHAT_MAX_USD_PER_THREAD: "1.00",
      },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const { docId, dvId } = await seedPublishedDoc(h.writer, { wsId: h.principal.workspaceId, idGen: h.container.idGen })
    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: string }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Summarize inflation with fallback" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { readonly id: string }
    await drainWorkerJobs(h.container)

    expect(writeAttempts).toEqual([{ model: "google/gemini-2.5-flash-lite", schemaSha: CHAT_SHA }])
    const turnRow = h.writer.readOnly(
      (db) =>
        db
          .prepare("select state from conversation_turn where workspace_id = ? and id = ?")
          .get(h.principal.workspaceId, turn.id) as { readonly state: string },
    )
    expect(turnRow.state).toBe("failed")
    const held = h.writer.readOnly((db) =>
      db
        .prepare("select id from usage_reservation where workspace_id = ? and state = 'held'")
        .all(h.principal.workspaceId),
    )
    expect(held).toEqual([])
  })
})
