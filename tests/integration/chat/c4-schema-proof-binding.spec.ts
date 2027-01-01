import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { nodeHasher } from "../../../core/adapters/hash"
import { computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"
import type { RuleRow, RunSummary } from "../../../core/domain/ai/rule-table"
import { AnswerDraftSchema, ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { releaseCheck } from "../../../scripts/release-check"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeLocalAnswerRules } from "./helpers"

const LEGACY_SHA = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(AnswerDraftSchema)))
const CHAT_SHA = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(ChatAnswerDraftSchema)))
const NOW = "2027-01-01T12:00:00.000Z"

async function seedMinimalPublishedDoc(h: Awaited<ReturnType<typeof createChatHarness>>) {
  const wsId = h.principal.workspaceId
  const srcId = h.container.idGen.next("src")
  const docId = h.container.idGen.next("doc")
  const dvId = h.container.idGen.next("dv")
  const pdfSha = nodeHasher.sha256(`pdf-${docId}`)
  await h.writer.write((db) => {
    const seq = (
      db
        .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
        .get(wsId) as { readonly s: number }
    ).s
    db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 16, 'application/pdf', ?, ?)").run(wsId, pdfSha, pdfSha, NOW)
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Seed', '{}', ?)").run(wsId, srcId, NOW)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'proof.pdf', 'Proof Doc', ?)").run(wsId, docId, srcId, NOW)
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, 16, 1, 'published', ?, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, seq, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, has_text, status) values (?, ?, 1, 0, 'ok')").run(wsId, dvId)
  })
  return { docId, dvId }
}

describe("C4 exact write schema proof binding (ChatAnswerDraftSchema vs legacy AnswerDraftSchema)", () => {
  it("dispatches ChatAnswerDraftSchema only when exact Chat schema proof is approved and rejects cross-schema dispatch", async (ctx) => {
    const observedWriteSchemas: string[] = []
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      const payload = req.payload as { readonly schemaSha?: string }
      if (payload.schemaSha) observedWriteSchemas.push(payload.schemaSha)
      return modelOutcome({ sentences: [] })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules(), writeSchemaMode: "chat" },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const cap = h.container.services.chat?.getCapabilities(h.principal)
    expect(cap?.ready).toBe(true)
    expect(cap?.proof.writeVerified).toBe(true)

    const { docId, dvId } = await seedMinimalPublishedDoc(h)
    const conv = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docId, documentVersionId: dvId }] } })).json()) as { readonly id: string }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Summarize inflation" } })
    expect(turnRes.status).toBe(202)
    await drainWorkerJobs(h.container)

    expect(observedWriteSchemas).toEqual([CHAT_SHA])

    const writeDecision = h.container.gateway.route({
      workspaceId: h.principal.workspaceId,
      task: "answer.write",
      inputs: {},
      constraints: { privacy: "local_only", maxCostUsd: Number.MAX_VALUE },
      jobId: null,
    })
    // Exact Chat proof must reject dispatching legacy schema SHA
    const mismatchGate = h.container.services.chat?.verifyDispatchGate(h.principal, {
      task: "answer.write",
      decision: writeDecision,
      schemaSha: LEGACY_SHA,
      expectedDestinationFingerprint: cap?.disclosure.destinationFingerprint,
    })
    expect(mismatchGate?.ok).toBe(false)
    if (mismatchGate && !mismatchGate.ok) expect(mismatchGate.code).toBe("missing_proof")
  })

  it("blocks Chat readiness, admission, and dispatch under legacy-only AnswerDraftSchema proof while preserving standalone Ask", async (ctx) => {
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

    const cap = h.container.services.chat?.getCapabilities(h.principal)
    expect(cap?.ready).toBe(false)
    expect(cap?.state).toBe("missing_proof")
    expect(cap?.proof.planVerified).toBe(true)
    expect(cap?.proof.writeVerified).toBe(false)

    const { docId, dvId } = await seedMinimalPublishedDoc(h)
    const conv = (await (await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docId, documentVersionId: dvId }] } })).json()) as { readonly id: string }
    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Summarize inflation" } })
    expect(turnRes.status).toBe(503)
    expect(transport.requests).toHaveLength(0)

    const writeDecision = h.container.gateway.route({
      workspaceId: h.principal.workspaceId,
      task: "answer.write",
      inputs: {},
      constraints: { privacy: "local_only", maxCostUsd: Number.MAX_VALUE },
      jobId: null,
    })
    for (const schemaSha of [CHAT_SHA, LEGACY_SHA]) {
      const gate = h.container.services.chat?.verifyDispatchGate(h.principal, {
        task: "answer.write",
        decision: writeDecision,
        schemaSha,
        expectedDestinationFingerprint: cap?.disclosure.destinationFingerprint,
      })
      expect(gate?.ok).toBe(false)
      if (gate && !gate.ok) expect(gate.code).toBe("missing_proof")
    }

    // Standalone Ask remains compatible with legacy AnswerDraftSchema proof
    const askRes = await h.callApi("POST", "/v1/asks", { body: { question: "Standalone legacy ask" } })
    expect(askRes.status).toBe(202)
    await drainWorkerJobs(h.container)
    expect(observedWriteSchemas).toEqual([LEGACY_SHA])
  })

  it("validates both ChatAnswerDraftSchema and legacy AnswerDraftSchema in release-check while rejecting unapproved schema hashes", () => {
    const writePrompt = readFileSync(path.join(process.cwd(), "config/prompts/answer-write.md"), "utf8")
    const writePromptSha = nodeHasher.sha256(writePrompt)
    const row: RuleRow = {
      id: "answer-write-v1",
      task: "answer.write",
      when: { capabilities: ["json_schema"] },
      model: "google/gemini-2.5-flash-lite",
      fallbacks: [],
      provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 4096 },
      costCeilingUsd: 0.05,
      gate: { id: "AC-139", run: "eval-answer-write-2027-01-01", result: "pass" },
    }
    const tableVersion = computeTableVersion([{ ...row, rowVersion: computeRowVersion(row, nodeHasher) }], nodeHasher)

    const checkWithSchema = (schemaSha256: string) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-rc-c4-"))
      try {
        mkdirSync(path.join(dir, "config/routes"), { recursive: true })
        mkdirSync(path.join(dir, "config/prompts"), { recursive: true })
        mkdirSync(path.join(dir, "eval/runs"), { recursive: true })
        mkdirSync(path.join(dir, "release"), { recursive: true })
        writeFileSync(
          path.join(dir, "release/allowlist.txt"),
          "release/allowlist.txt\nrelease/pdf-manifest.json\nconfig/routes/*.json\nconfig/prompts/*.md\neval/runs/*.json\n",
        )
        writeFileSync(path.join(dir, "release/pdf-manifest.json"), JSON.stringify({ files: [] }))
        writeFileSync(path.join(dir, "config/prompts/answer-write.md"), writePrompt)
        writeFileSync(
          path.join(dir, "config/routes/routes-2027-01-01.1.json"),
          JSON.stringify({ schemaVersion: "cs.routes/1", date: "2027-01-01", rules: [row] }),
        )
        const summary: RunSummary = {
          schemaVersion: "cs.eval.run/1",
          runId: "eval-answer-write-2027-01-01",
          gateId: "AC-139",
          task: "answer.write",
          model: row.model,
          provider: row.provider.order[0],
          tableVersion,
          promptSha256: writePromptSha,
          schemaSha256,
          result: "pass",
          metrics: { schemaConformance: 1 },
          createdAt: "2027-01-01T00:00:00Z",
        }
        writeFileSync(path.join(dir, "eval/runs", `${summary.runId}.json`), JSON.stringify(summary))
        return releaseCheck({ exportDir: dir, publicCi: true, smoke: true })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    expect(checkWithSchema(CHAT_SHA).ok).toBe(true)
    expect(checkWithSchema(LEGACY_SHA).ok).toBe(true)
    expect(checkWithSchema(nodeHasher.sha256("tampered-schema")).ok).toBe(false)
  })
})
