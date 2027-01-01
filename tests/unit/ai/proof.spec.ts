import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { nodeHasher } from "../../../core/adapters/hash"
import { computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"
import { verifyAuthenticGateProof } from "../../../core/domain/ai/proof"
import { route } from "../../../core/domain/ai/route"
import { validateRuleTable, type RuleRow, type RunSummary } from "../../../core/domain/ai/rule-table"
import { TASKS } from "../../../core/domain/ai/tasks"
import { PlanSchema } from "../../../core/domain/answer/plan.schema"
import type { Id } from "../../../core/domain/ids"
import { releaseCheck } from "../../../scripts/release-check"

const TABLE_SHA = nodeHasher.sha256("test-authentic-table-v1")
const PROMPT_SHA = nodeHasher.sha256("test-authentic-prompt-v1")
const SCHEMA_SHA = nodeHasher.sha256("test-authentic-schema-v1")
const MISMATCH_SHA = nodeHasher.sha256("test-non-placeholder-mismatch-v1")

function makeStageMap() {
  return Object.fromEntries(
    TASKS.map((t) => {
      if (t.startsWith("extract.")) return [t, { stage: "extraction" as const }]
      if (t.startsWith("answer.")) return [t, { stage: "answer" as const }]
      if (t.startsWith("dashboard.") || t === "report.compose") return [t, { stage: "compose" as const }]
      return [t, { stage: "exempt" as const, reason: "exempt" }]
    }),
  )
}

function makeSummary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    schemaVersion: "cs.eval.run/1",
    runId: "eval-answer-plan-2027-01-01",
    gateId: "AC-139",
    task: "answer.plan",
    model: "google/gemini-2.5-flash-lite",
    provider: "Google AI Studio",
    tableVersion: TABLE_SHA,
    promptSha256: PROMPT_SHA,
    schemaSha256: SCHEMA_SHA,
    result: "pass",
    metrics: { schemaConformance: 1, citationAccuracy: 0.98 },
    createdAt: "2027-01-01T00:00:00Z",
    ...overrides,
  }
}

function makeAnswerPlanRow(overrides: Partial<RuleRow> = {}): RuleRow {
  return {
    id: "answer-plan-v1",
    task: "answer.plan",
    when: { capabilities: ["json_schema"] },
    model: "google/gemini-2.5-flash-lite",
    fallbacks: [],
    provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
    params: { temperature: 0, maxOutputTokens: 4096 },
    costCeilingUsd: 0.05,
    gate: { id: "AC-139", run: "eval-answer-plan-2027-01-01", result: "pass" },
    ...overrides,
  }
}

function writeReleaseProofFixture(opts: {
  readonly dir: string
  readonly row: RuleRow
  readonly extraRules?: readonly Record<string, unknown>[]
  readonly summary: RunSummary | null
  readonly promptText?: string | null
}) {
  const { dir, row, extraRules = [], summary, promptText = "plan prompt v1" } = opts
  mkdirSync(path.join(dir, "config/routes"), { recursive: true })
  mkdirSync(path.join(dir, "config/prompts"), { recursive: true })
  mkdirSync(path.join(dir, "eval/runs"), { recursive: true })
  mkdirSync(path.join(dir, "release"), { recursive: true })
  writeFileSync(
    path.join(dir, "release/allowlist.txt"),
    "release/allowlist.txt\nrelease/pdf-manifest.json\nconfig/routes/*.json\nconfig/prompts/*.md\neval/runs/*.json\n",
  )
  writeFileSync(path.join(dir, "release/pdf-manifest.json"), JSON.stringify({ files: [] }))
  if (promptText !== null) {
    writeFileSync(path.join(dir, "config/prompts/answer-plan.md"), promptText)
  }
  writeFileSync(
    path.join(dir, "config/routes/routes-2027-01-01.1.json"),
    JSON.stringify({ schemaVersion: "cs.routes/1", date: "2027-01-01", rules: [row, ...extraRules] }),
  )
  if (summary) {
    writeFileSync(path.join(dir, "eval/runs", `${summary.runId}.json`), JSON.stringify(summary))
  }
}

describe("authentic gate proof verification", () => {
  it("accepts a matching authentic gate run summary bound to tableVersion, promptSha256, schemaSha256, and metrics", () => {
    const res = verifyAuthenticGateProof({
      row: makeAnswerPlanRow(),
      summary: makeSummary(),
      tableVersion: TABLE_SHA,
      expectedPromptSha256: PROMPT_SHA,
      expectedSchemaSha256: SCHEMA_SHA,
    })
    expect(res).toEqual({ ok: true })
  })

  it("rejects missing gate, missing summary, fixture run IDs, placeholder hashes, empty metrics, and non-placeholder hash mismatches", () => {
    const cases: readonly { readonly name: string; readonly row: RuleRow; readonly summary: RunSummary | undefined }[] = [
      { name: "missing gate", row: makeAnswerPlanRow({ gate: undefined }), summary: makeSummary() },
      { name: "missing summary", row: makeAnswerPlanRow(), summary: undefined },
      {
        name: "fixture run id",
        row: makeAnswerPlanRow({ gate: { id: "AC-139", run: "fixture-w14-plan", result: "pass" } }),
        summary: makeSummary({ runId: "fixture-w14-plan" }),
      },
      { name: "placeholder tableVersion", row: makeAnswerPlanRow(), summary: makeSummary({ tableVersion: "0".repeat(64) }) },
      { name: "placeholder promptSha256", row: makeAnswerPlanRow(), summary: makeSummary({ promptSha256: "a".repeat(64) }) },
      { name: "empty metrics", row: makeAnswerPlanRow(), summary: makeSummary({ metrics: {} }) },
      { name: "non-placeholder promptSha256 mismatch", row: makeAnswerPlanRow(), summary: makeSummary({ promptSha256: MISMATCH_SHA }) },
      { name: "non-placeholder schemaSha256 mismatch", row: makeAnswerPlanRow(), summary: makeSummary({ schemaSha256: MISMATCH_SHA }) },
      { name: "non-placeholder tableVersion mismatch", row: makeAnswerPlanRow(), summary: makeSummary({ tableVersion: MISMATCH_SHA }) },
    ]

    for (const tc of cases) {
      const res = verifyAuthenticGateProof({
        row: tc.row,
        summary: tc.summary,
        tableVersion: TABLE_SHA,
        expectedPromptSha256: PROMPT_SHA,
        expectedSchemaSha256: SCHEMA_SHA,
      })
      expect(res.ok, tc.name).toBe(false)
    }
  })

  it("stores gateSummariesByRuleId on ValidatedRuleTable without changing tableVersion digest", () => {
    const row = makeAnswerPlanRow()
    const expectedTableVersion = computeTableVersion(
      [{ ...row, rowVersion: computeRowVersion(row, nodeHasher) }],
      nodeHasher,
    )
    const summary = makeSummary({ tableVersion: expectedTableVersion })
    const table = validateRuleTable({
      rawTable: { schemaVersion: "cs.routes/1", date: "2027-01-01", rules: [row] },
      catalog: {
        date: "2027-01-01",
        models: [
          { id: "google/gemini-2.5-flash-lite", providers: ["Google AI Studio"], capabilities: ["json_schema"], contextLength: 1048576, zdr: true },
        ],
      },
      prices: { date: "2027-01-01", models: { "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 } } },
      stageMap: makeStageMap(),
      runSummaries: { [summary.runId]: summary },
      hasher: nodeHasher,
      mode: "runtime",
    })
    expect(table.tableVersion).toBe(expectedTableVersion)
    expect(table.gateSummariesByRuleId?.get(row.id)).toEqual(summary)
  })
})

describe("local-only routing never falls back remotely", () => {
  it("strips non-local fallbacks and disables provider fallbacks whenever a route row is local", () => {
    const localRow = makeAnswerPlanRow({
      id: "answer-plan-local",
      model: "local/llama-3.2-vision",
      fallbacks: ["google/gemini-2.5-flash-lite"],
      provider: { order: ["local"], allowFallbacks: true, dataCollection: "deny", zdr: true, local: true },
      costCeilingUsd: 0,
    })
    const summary = makeSummary({ model: "local/llama-3.2-vision", provider: "local" })
    const table = validateRuleTable({
      rawTable: { schemaVersion: "cs.routes/1", date: "2027-01-01", rules: [localRow] },
      catalog: {
        date: "2027-01-01",
        models: [
          { id: "local/llama-3.2-vision", providers: ["local"], capabilities: ["json_schema"], contextLength: 128000, zdr: true, local: true },
          { id: "google/gemini-2.5-flash-lite", providers: ["Google AI Studio"], capabilities: ["json_schema"], contextLength: 1048576, zdr: true },
        ],
      },
      prices: { date: "2027-01-01", models: {} },
      stageMap: makeStageMap(),
      runSummaries: { [summary.runId]: summary },
      hasher: nodeHasher,
      mode: "runtime",
    })

    const decision = route(table, {
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"ws">,
      task: "answer.plan",
      inputs: {},
      constraints: { privacy: "no_train", maxCostUsd: 1 },
      jobId: null,
    })
    expect(decision.provider.local).toBe(true)
    expect(decision.provider.allowFallbacks).toBe(false)
    expect(decision.fallbacks).toEqual([])
  })

  it("refuses to send a local provider decision to a non-loopback baseUrl before opening a socket", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const transport = createOpenRouterTransport({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      fetchImpl,
    })
    await expect(
      transport.send(
        {
          task: "answer.plan",
          model: "local/llama-3.2-vision",
          ruleId: "answer-plan-local",
          rowVersion: "r1",
          tableVersion: "t1",
          privacy: "no_train",
          provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
          params: { temperature: 0, maxOutputTokens: 128 },
          payload: { kind: "chat", messages: [{ role: "user", content: "hi" }] },
          inputSha256: "a".repeat(64),
          cacheKey: "b".repeat(64),
          hopIndex: 0,
        },
        { signal: new AbortController().signal, clock: { now: () => new Date() } },
      ),
    ).rejects.toThrow(/loopback/i)
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe("release-check authentic gate enforcement", () => {
  it("rejects fixture approvals and non-placeholder mismatched digests, and accepts exact matching proof", () => {
    const realPrompt = readFileSync(path.join(process.cwd(), "config/prompts/answer-plan.md"), "utf8")
    const realPromptSha = nodeHasher.sha256(realPrompt)
    const realSchemaSha = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(PlanSchema)))
    const row = makeAnswerPlanRow()
    const realTableSha = computeTableVersion([{ ...row, rowVersion: computeRowVersion(row, nodeHasher) }], nodeHasher)

    const dirFixture = mkdtempSync(path.join(os.tmpdir(), "exhibit-rc-fix-"))
    const dirMismatch = mkdtempSync(path.join(os.tmpdir(), "exhibit-rc-mis-"))
    const dirValid = mkdtempSync(path.join(os.tmpdir(), "exhibit-rc-ok-"))
    try {
      const fixRow = makeAnswerPlanRow({ gate: { id: "AC-139", run: "fixture-w14-plan", result: "pass" } })
      writeReleaseProofFixture({
        dir: dirFixture,
        row: fixRow,
        summary: makeSummary({ runId: "fixture-w14-plan", tableVersion: "0".repeat(64), metrics: {} }),
        promptText: realPrompt,
      })
      const fixRes = releaseCheck({ exportDir: dirFixture, publicCi: true, smoke: true })
      expect(fixRes.ok).toBe(false)
      expect(fixRes.errors.some((e) => /fixture/i.test(e))).toBe(true)

      writeReleaseProofFixture({
        dir: dirMismatch,
        row,
        summary: makeSummary({ tableVersion: MISMATCH_SHA, promptSha256: realPromptSha, schemaSha256: realSchemaSha }),
        promptText: realPrompt,
      })
      const misRes = releaseCheck({ exportDir: dirMismatch, publicCi: true, smoke: true })
      expect(misRes.ok).toBe(false)
      expect(misRes.errors.some((e) => /tableVersion mismatch/i.test(e))).toBe(true)

      writeReleaseProofFixture({
        dir: dirValid,
        row,
        summary: makeSummary({ tableVersion: realTableSha, promptSha256: realPromptSha, schemaSha256: realSchemaSha }),
        promptText: realPrompt,
      })
      const okRes = releaseCheck({ exportDir: dirValid, publicCi: true, smoke: true })
      expect(okRes.errors).toEqual([])
      expect(okRes.ok).toBe(true)
    } finally {
      rmSync(dirFixture, { recursive: true, force: true })
      rmSync(dirMismatch, { recursive: true, force: true })
      rmSync(dirValid, { recursive: true, force: true })
    }
  })

  it("fails closed when required answer bindings are absent in runtime proof or when prompt file or table version is uncomputable in release-check", () => {
    const missingPromptBinding = verifyAuthenticGateProof({
      row: makeAnswerPlanRow(),
      summary: makeSummary(),
      tableVersion: TABLE_SHA,
      expectedSchemaSha256: SCHEMA_SHA,
    })
    expect(missingPromptBinding.ok).toBe(false)

    const missingTableBinding = verifyAuthenticGateProof({
      row: makeAnswerPlanRow(),
      summary: makeSummary(),
      expectedPromptSha256: PROMPT_SHA,
      expectedSchemaSha256: SCHEMA_SHA,
    })
    expect(missingTableBinding.ok).toBe(false)

    const realPrompt = readFileSync(path.join(process.cwd(), "config/prompts/answer-plan.md"), "utf8")
    const realPromptSha = nodeHasher.sha256(realPrompt)
    const realSchemaSha = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(PlanSchema)))
    const row = makeAnswerPlanRow()
    const realTableSha = computeTableVersion([{ ...row, rowVersion: computeRowVersion(row, nodeHasher) }], nodeHasher)

    const dirNoPrompt = mkdtempSync(path.join(os.tmpdir(), "exhibit-rc-noprompt-"))
    const dirBadSibling = mkdtempSync(path.join(os.tmpdir(), "exhibit-rc-badsib-"))
    try {
      writeReleaseProofFixture({
        dir: dirNoPrompt,
        row,
        summary: makeSummary({ tableVersion: realTableSha, promptSha256: realPromptSha, schemaSha256: realSchemaSha }),
        promptText: null,
      })
      const noPromptRes = releaseCheck({ exportDir: dirNoPrompt, publicCi: true, smoke: true })
      expect(noPromptRes.ok).toBe(false)
      expect(noPromptRes.errors.some((e) => /prompt/i.test(e))).toBe(true)

      writeReleaseProofFixture({
        dir: dirBadSibling,
        row,
        extraRules: [{ id: "malformed-sibling", task: "invalid.task" }],
        summary: makeSummary({ tableVersion: realTableSha, promptSha256: realPromptSha, schemaSha256: realSchemaSha }),
        promptText: realPrompt,
      })
      const badSibRes = releaseCheck({ exportDir: dirBadSibling, publicCi: true, smoke: true })
      expect(badSibRes.ok).toBe(false)
      expect(badSibRes.errors.some((e) => /tableVersion|malformed|rule/i.test(e))).toBe(true)
    } finally {
      rmSync(dirNoPrompt, { recursive: true, force: true })
      rmSync(dirBadSibling, { recursive: true, force: true })
    }
  })
})
