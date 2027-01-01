import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { nodeHasher } from "../../../core/adapters/hash"
import { createChatService } from "../../../core/application/chat/capability"
import {
  evaluateChatLimits,
  usdCostToMicrosCeil,
  usdLimitToMicrosFloor,
} from "../../../core/application/chat/limits"
import { loadConfig } from "../../../core/config/load"
import { computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"
import { validateRuleTable, type RuleRow, type RunSummary } from "../../../core/domain/ai/rule-table"
import { TASKS } from "../../../core/domain/ai/tasks"
import { ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { PlanSchema } from "../../../core/domain/answer/plan.schema"
import type { Id } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../../integration/ingest/helpers"
import { askHarness } from "../../integration/ask/helpers"
import { modelOutcome } from "../../integration/stage2/helpers"

describe("C2 chat bounds (no round-up, no overflow) and standalone ask isolation", () => {
  it("floors USD limits to micros without rounding up and rejects safe-integer overflow", () => {
    expect(usdLimitToMicrosFloor(0.29)).toBe(290_000)
    expect(usdLimitToMicrosFloor(0.06)).toBe(60_000)
    expect(usdLimitToMicrosFloor(0.0500009)).toBe(50_000)
    expect(usdLimitToMicrosFloor(0.0000009)).toBe(0)
    expect(usdLimitToMicrosFloor(5e-7)).toBe(0)
    expect(usdLimitToMicrosFloor(0)).toBeNull()
    expect(usdLimitToMicrosFloor(-1)).toBeNull()
    expect(usdLimitToMicrosFloor(Number.POSITIVE_INFINITY)).toBeNull()
    expect(usdLimitToMicrosFloor(9_007_199_255)).toBeNull()
    expect(usdLimitToMicrosFloor(1e20)).toBeNull()

    expect(usdCostToMicrosCeil(0.05)).toBe(50_000)
    expect(usdCostToMicrosCeil(0.0000001)).toBe(1)
    expect(usdCostToMicrosCeil(0)).toBe(0)
    expect(usdCostToMicrosCeil(9_007_199_255)).toBeNull()
  })

  it("never rounds up fractional Chat USD caps in evaluateChatLimits and blocks overflowed ceilings", () => {
    const { config } = loadConfig({
      CS_CHAT_MAX_USD_PER_TURN: "0.0500009",
      CS_CHAT_MAX_USD_PER_THREAD: "0.0500009",
    })
    const decision = {
      task: "answer.plan" as const,
      ruleId: "r1",
      rowVersion: "v1",
      tableVersion: "tv1",
      model: "google/gemini-2.5-flash-lite",
      fallbacks: [],
      provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny" as const, zdr: true, local: false },
      params: { temperature: 0 as const, maxOutputTokens: 4096 },
      costCeilingUsd: 0.050001,
    }
    const evaluated = evaluateChatLimits(
      config,
      { plan: decision, write: { ...decision, task: "answer.write" } },
      { workspace: null, principal: null },
    )
    expect(evaluated.limits.turnLimitMicros).toBe(50_000)
    expect(evaluated.limits.threadLimitMicros).toBe(50_000)
    expect(evaluated.limits.minAttemptMicros).toBe(50_001)
    expect(evaluated.blocked?.state).toBe("budget_exhausted")

    const overflow = evaluateChatLimits(
      loadConfig({ CS_CHAT_MAX_USD_PER_TURN: "100", CS_CHAT_MAX_USD_PER_THREAD: "500" }).config,
      {
        plan: { ...decision, costCeilingUsd: 9_007_199_255 },
        write: { ...decision, task: "answer.write", costCeilingUsd: 9_007_199_255 },
      },
      { workspace: null, principal: null },
    )
    expect(overflow.blocked?.state).toBe("budget_exhausted")
  })

  it("rejects overflowed Chat USD limits at config load time", () => {
    expect(() => loadConfig({ CS_CHAT_MAX_USD_PER_TURN: "10000000000" })).toThrow(/CS_CHAT_MAX_USD_PER_TURN/)
    expect(() => loadConfig({ CS_CHAT_MAX_USD_PER_THREAD: "1e20" })).toThrow(/CS_CHAT_MAX_USD_PER_THREAD/)
  })

  it("isolates standalone POST /v1/asks from Chat-specific CS_CHAT_MAX_USD_* caps", async (ctx) => {
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      return modelOutcome({ sentences: [] })
    })
    const h = await askHarness(ctx, {
      overrides: { gatewayTransport: transport },
      config: {
        CS_CHAT_MAX_USD_PER_TURN: "0.0001",
        CS_CHAT_MAX_USD_PER_THREAD: "0.0001",
      },
    })
    const created = await h.request("POST", "", { body: { question: "Compare revenue" } })
    expect(created.status).toBe(202)
    const { id } = (await created.json()) as { id: string }
    await drainWorkerJobs(h.container)

    // Standalone ask must complete both plan and write calls without being capped by CS_CHAT_MAX_USD_*
    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.write"])
    const ask = await h.get(id)
    expect(ask.answer?.capReached).toBeUndefined()
  })

  it("verifies actual selected plan/write route gate proof for non-default input token buckets", () => {
    const rules: RuleRow[] = [
      {
        id: "plan-small-verified",
        task: "answer.plan",
        when: { capabilities: ["json_schema"], tokensBelow: 100 },
        model: "google/gemini-2.5-flash-lite",
        fallbacks: [],
        provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
        params: { temperature: 0, maxOutputTokens: 4096 },
        costCeilingUsd: 0.01,
        gate: { id: "AC-139", run: "eval-plan-small-2027-01-01", result: "pass" },
      },
      {
        id: "plan-large-unverified",
        task: "answer.plan",
        when: { capabilities: ["json_schema"] },
        model: "google/gemini-2.5-flash-lite",
        fallbacks: [],
        provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
        params: { temperature: 0, maxOutputTokens: 4096 },
        costCeilingUsd: 0.05,
        gate: { id: "AC-139", run: "fixture-unverified-plan", result: "pass" },
      },
      {
        id: "write-verified",
        task: "answer.write",
        when: { capabilities: ["json_schema"] },
        model: "google/gemini-2.5-flash-lite",
        fallbacks: [],
        provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
        params: { temperature: 0, maxOutputTokens: 4096 },
        costCeilingUsd: 0.05,
        gate: { id: "AC-139", run: "eval-write-2027-01-01", result: "pass" },
      },
    ]
    const catalog = JSON.parse(
      readFileSync(path.join(process.cwd(), "config/models/catalog-2026-12-26.json"), "utf8"),
    ) as unknown
    const prices = JSON.parse(
      readFileSync(path.join(process.cwd(), "config/prices-2026-12-26.json"), "utf8"),
    ) as unknown
    const tableVersion = computeTableVersion(
      rules.map((r) => ({ ...r, rowVersion: computeRowVersion(r, nodeHasher) })),
      nodeHasher,
    )
    const planPromptSha = nodeHasher.sha256(readFileSync(path.join(process.cwd(), "config/prompts/answer-plan.md"), "utf8"))
    const writePromptSha = nodeHasher.sha256(readFileSync(path.join(process.cwd(), "config/prompts/answer-write.md"), "utf8"))
    const planSchemaSha = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(PlanSchema)))
    const writeSchemaSha = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(ChatAnswerDraftSchema)))
    const runSummaries: Record<string, RunSummary> = {
      "eval-plan-small-2027-01-01": {
        schemaVersion: "cs.eval.run/1",
        runId: "eval-plan-small-2027-01-01",
        gateId: "AC-139",
        task: "answer.plan",
        model: "google/gemini-2.5-flash-lite",
        provider: "Google AI Studio",
        tableVersion,
        promptSha256: planPromptSha,
        schemaSha256: planSchemaSha,
        result: "pass",
        metrics: { schemaConformance: 1 },
        createdAt: "2027-01-01T00:00:00Z",
      },
      "fixture-unverified-plan": {
        schemaVersion: "cs.eval.run/1",
        runId: "fixture-unverified-plan",
        gateId: "AC-139",
        task: "answer.plan",
        model: "google/gemini-2.5-flash-lite",
        provider: "Google AI Studio",
        tableVersion: "0".repeat(64),
        promptSha256: "a".repeat(64),
        schemaSha256: "b".repeat(64),
        result: "pass",
        metrics: {},
        createdAt: "2027-01-01T00:00:00Z",
      },
      "eval-write-2027-01-01": {
        schemaVersion: "cs.eval.run/1",
        runId: "eval-write-2027-01-01",
        gateId: "AC-139",
        task: "answer.write",
        model: "google/gemini-2.5-flash-lite",
        provider: "Google AI Studio",
        tableVersion,
        promptSha256: writePromptSha,
        schemaSha256: writeSchemaSha,
        result: "pass",
        metrics: { schemaConformance: 1 },
        createdAt: "2027-01-01T00:00:00Z",
      },
    }
    const stageMap = Object.fromEntries(
      TASKS.map((t) => {
        if (t.startsWith("extract.")) return [t, { stage: "extraction" as const }]
        if (t.startsWith("answer.")) return [t, { stage: "answer" as const }]
        if (t.startsWith("dashboard.") || t === "report.compose") return [t, { stage: "compose" as const }]
        return [t, { stage: "exempt" as const, reason: "exempt" }]
      }),
    )
    const table = validateRuleTable({
      rawTable: {
        schemaVersion: "cs.routes/1",
        date: "2027-01-01",
        rules,
      },
      catalog,
      prices,
      stageMap,
      runSummaries,
      hasher: nodeHasher,
    })
    expect(table.tableVersion).toBe(tableVersion)
    const { config } = loadConfig({
      OPENROUTER_API_KEY: "test-placeholder-token-1234",
      CS_CHAT_MAX_USD_PER_TURN: "0.50",
      CS_CHAT_MAX_USD_PER_THREAD: "2.00",
    })
    const writer = {
      readOnly: <T>(fn: (db: { prepare: () => { all: () => unknown[] } }) => T): T =>
        fn({ prepare: () => ({ all: () => [] }) }),
      write: () => Promise.reject(new Error("unused")),
      unitOfWork: () => Promise.reject(new Error("unused")),
    }
    const chat = createChatService({
      config,
      ruleTable: table,
      writer: writer as never,
      clock: { now: () => new Date("2027-01-01T12:00:00.000Z") },
      hasher: nodeHasher,
    })
    const principal = {
      kind: "user" as const,
      userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"usr">,
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">,
      role: "owner" as const,
      via: "local" as const,
    }
    // Default empty-input capability is READY (routes to plan-small-verified + write-verified)
    const cap = chat.getCapabilities(principal)
    expect(cap.ready).toBe(true)

    // Actual dispatch selecting plan-large-unverified MUST be rejected
    const gate = chat.verifyDispatchGate(principal, {
      task: "answer.plan",
      decision: {
        task: "answer.plan",
        ruleId: "plan-large-unverified",
        rowVersion: table.rules[1].rowVersion,
        tableVersion: table.tableVersion,
        model: "google/gemini-2.5-flash-lite",
        fallbacks: [],
        provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: false },
        params: table.rules[1].params,
        costCeilingUsd: 0.05,
      },
      expectedDestinationFingerprint: cap.disclosure.destinationFingerprint,
    })
    expect(gate.ok).toBe(false)
    if (!gate.ok) {
      expect(gate.code).toBe("missing_proof")
      expect(gate.reason).toMatch(/fixture|proof|gate/i)
    }

    // Actual dispatch with destination fingerprint mismatch MUST be rejected
    const destMismatch = chat.verifyDispatchGate(principal, {
      task: "answer.plan",
      decision: {
        task: "answer.plan",
        ruleId: "plan-small-verified",
        rowVersion: table.rules[0].rowVersion,
        tableVersion: table.tableVersion,
        model: "google/gemini-2.5-flash-lite",
        fallbacks: [],
        provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: false },
        params: table.rules[0].params,
        costCeilingUsd: 0.01,
      },
      expectedDestinationFingerprint: "other-destination-fingerprint",
    })
    expect(destMismatch.ok).toBe(false)
    if (!destMismatch.ok) {
      expect(destMismatch.code).toBe("destination_changed")
    }
  })
})
