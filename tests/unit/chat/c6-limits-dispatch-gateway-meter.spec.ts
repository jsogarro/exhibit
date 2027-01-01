import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import { createGateway } from "../../../core/application/ai/gateway"
import { AskCap, RetryableAttemptError, type AskCallOptions } from "../../../core/application/ask/attempts"
import type { ChatCapabilitiesView } from "../../../core/application/chat/capability"
import {
  evaluateDispatchGate,
  resolveApprovedWriteSchemaForDecision,
  verifyPairProofs,
  type DispatchGateBindings,
} from "../../../core/application/chat/dispatch-gate"
import {
  evaluateChatLimits,
  readRemainingCaps,
  resolveEffectiveTurnLimitMicros,
  usdCostToMicrosCeil,
  usdLimitToMicrosFloor,
} from "../../../core/application/chat/limits"
import type { SqlDbLike, SqlWriterLike } from "../../../core/application/deletion/types"
import type { Principal } from "../../../core/application/local/principal"
import {
  GatewayError,
  type CallRecord,
  type GatewayTransport,
  type TransportResponse,
  type UsageMeter,
  type UsageReservation,
} from "../../../core/application/ports/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import { loadConfig } from "../../../core/config/load"
import { computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"
import type { RouteDecision } from "../../../core/domain/ai/route"
import {
  getRequiredCapabilitiesForTask,
  RuleTableValidationError,
  validateRuleTable,
  type RuleRow,
  type RunSummary,
  type ValidatedRuleRow,
  type ValidatedRuleTable,
} from "../../../core/domain/ai/rule-table"
import { parseStageMap, type StageMap } from "../../../core/domain/ai/stage-map"
import { TASKS } from "../../../core/domain/ai/tasks"
import type { Id, IdGen, Prefix } from "../../../core/domain/ids"

const WS_ID = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">
const USR_ID = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"usr">
const KEY_ID = "key_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"key">
const SHR_ID = "shr_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"shr">
const JOB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"job">
const JOB_SIB_ID = "job_01ARZ3NDEKTSV4RRFFQ69G5FA2" as Id<"job">

const USER_PRINCIPAL: Principal = {
  kind: "user",
  userId: USR_ID,
  workspaceId: WS_ID,
  role: "owner",
  via: "local",
}

const API_KEY_PRINCIPAL: Principal = {
  kind: "apiKey",
  keyId: KEY_ID,
  userId: USR_ID,
  workspaceId: WS_ID,
  role: "owner",
  scopes: new Set(["ask", "read", "write"]),
}

const SYSTEM_PRINCIPAL: Principal = {
  kind: "system",
  job: JOB_ID,
  actAs: USER_PRINCIPAL,
}

const SHARE_PRINCIPAL: Principal = {
  kind: "share",
  linkId: SHR_ID,
  workspaceId: WS_ID,
}

type TestTransportMode = "unknown" | "http_fallback" | "schema_fail" | "retry_cap" | "stt" | "stale"

function makeIdGen(): IdGen {
  let seq = 0
  return {
    next<P extends Prefix>(prefix: P): Id<P> {
      seq += 1
      return `${prefix}_01ARZ3NDEKTSV4RRFFQ69G5${String(seq).padStart(3, "0")}` as Id<P>
    },
  }
}

function makeFakeCapsWriter(params: {
  readonly limitRows: readonly Record<string, unknown>[]
  readonly ledgerSum: number
  readonly heldSum: number
}): SqlWriterLike {
  let ops = 0
  const db: SqlDbLike = {
    prepare(sql: string) {
      return {
        run: () => ({ changes: 0 }),
        all: () => (sql.includes("from usage_limit") ? [...params.limitRows] : []),
        get: () => {
          if (sql.includes("from usage_ledger")) return { s: params.ledgerSum }
          if (sql.includes("from usage_reservation")) return { h: params.heldSum }
          return null
        },
      }
    },
    exec: () => {
      ops += 1
    },
    pragma: () => ops,
  }
  return {
    write: (fn) => Promise.resolve(fn(db)),
    unitOfWork: (fn) => fn(db),
    readOnly: (fn) => fn(db),
  }
}

function makeStageMap(): StageMap {
  return parseStageMap(Object.fromEntries(TASKS.map((t) => [t, { stage: "answer" }])))
}

function makeRuleRow(overrides: Partial<RuleRow> = {}): RuleRow {
  return {
    id: "r_plan",
    task: "answer.plan",
    when: {},
    model: "primary/model",
    fallbacks: ["fallback/model"],
    provider: { order: ["LocalProv"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: false },
    params: { temperature: 0, maxOutputTokens: 512 },
    costCeilingUsd: 0.05,
    ...overrides,
  }
}

function buildValidatedTable(params: {
  readonly rows: readonly RuleRow[]
  readonly summariesByRuleId?: ReadonlyMap<string, RunSummary>
}): ValidatedRuleTable {
  const validatedRows: ValidatedRuleRow[] = params.rows.map((r) => ({
    ...r,
    rowVersion: computeRowVersion(r, nodeHasher),
  }))
  const tableVersion = computeTableVersion(validatedRows, nodeHasher)
  const summaries = new Map<string, RunSummary>()
  for (const [ruleId, summary] of params.summariesByRuleId ?? []) {
    summaries.set(ruleId, { ...summary, tableVersion })
  }
  return {
    schemaVersion: "cs.routes/1",
    date: "2026-12-31",
    tableVersion,
    candidate: false,
    measure: false,
    rules: validatedRows,
    catalogById: new Map([
      [
        "primary/model",
        { id: "primary/model", providers: ["LocalProv"], capabilities: ["stt"], contextLength: 8192, zdr: true },
      ],
      [
        "fallback/model",
        { id: "fallback/model", providers: ["LocalProv"], capabilities: ["stt"], contextLength: 8192, zdr: true },
      ],
    ]),
    pricesById: new Map([
      ["primary/model", { inputPerMTokUsd: 1, outputPerMTokUsd: 2 }],
      ["fallback/model", { inputPerMTokUsd: 1, outputPerMTokUsd: 2 }],
    ]),
    stageMap: makeStageMap(),
    gateSummariesByRuleId: summaries,
  }
}

function makeDecisionFromRow(row: ValidatedRuleRow, tableVersion: string): RouteDecision {
  return {
    task: row.task,
    ruleId: row.id,
    rowVersion: row.rowVersion,
    tableVersion,
    model: row.model,
    fallbacks: row.fallbacks,
    provider: {
      ...row.provider,
      zdr: row.provider.zdr ?? false,
      local: row.provider.local ?? false,
    },
    params: row.params,
    costCeilingUsd: row.costCeilingUsd,
  }
}

function makeReadyCapability(tableVersion: string, fingerprint = "fp_1"): ChatCapabilitiesView {
  return {
    ready: true,
    state: "ready",
    reason: "Ready",
    routeLocality: "remote",
    proof: { planVerified: true, writeVerified: true, tableVersion },
    disclosure: {
      destinationKind: "remote",
      destinationOrigin: "https://openrouter.ai",
      destinationFingerprint: fingerprint,
      privacyLevel: "zdr",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Remote",
    },
    limits: {
      billable: true,
      turnLimitMicros: 500_000,
      threadLimitMicros: 1_000_000,
      estimatedMaxTurnMicros: 500_000,
      minAttemptMicros: 50_000,
      remainingWorkspaceMicros: null,
      remainingPrincipalMicros: null,
    },
    caps: { maxModelCalls: 6, maxRetrievalRounds: 2, maxRetries: 2, timeoutMs: 30_000 },
  }
}

function makeOkResponse(payload: unknown): TransportResponse {
  return {
    payload,
    actualModel: "primary/model",
    actualProvider: "LocalProv",
    inputTokens: 10,
    outputTokens: 5,
    providerCostUsd: 0.001,
    latencyMs: 12,
    cacheHit: false,
  }
}

async function reserveOrThrow(
  meter: UsageMeter,
  task: "answer.plan" | "stt" = "answer.plan",
  micros = 50_000,
): Promise<UsageReservation> {
  const res = await meter.reserve(USER_PRINCIPAL, JOB_ID, task, micros)
  if (!res.ok) throw new Error(`unexpected reservation denial: ${res.reason}`)
  return res.reservation
}

function createTestTransport(getMode: () => TestTransportMode): GatewayTransport {
  return {
    send(req) {
      switch (getMode()) {
        case "unknown":
          return Promise.reject(new Error("socket hang up"))
        case "http_fallback":
          return req.hopIndex === 0
            ? Promise.reject(Object.assign(new Error("503 upstream"), { cause: { status: 503 } }))
            : Promise.resolve(makeOkResponse({ ok: true }))
        case "schema_fail":
          return Promise.resolve(makeOkResponse({ bad: true }))
        case "retry_cap":
          return Promise.reject(new RetryableAttemptError(new Error("429"), "rate_limit", 25))
        case "stale":
          return Promise.reject(new GatewayError("stale_recording", "stale"))
        case "stt":
          return Promise.resolve(makeOkResponse({ text: "hello" }))
      }
    },
  }
}

describe("C6 Chat limits, remaining caps, and safe-integer bounds", () => {
  it("handles extreme scientific USD scaling, turn/thread cap resolution, and principal limit buckets", () => {
    expect(usdLimitToMicrosFloor(1e-40)).toBe(0)
    expect(usdCostToMicrosCeil(1e-40)).toBe(1)
    expect(usdCostToMicrosCeil(Number.NaN)).toBeNull()
    expect(usdCostToMicrosCeil(1e35)).toBeNull()

    const unsetCap = loadConfig({}).config.CS_CHAT_MAX_USD_PER_TURN
    expect(resolveEffectiveTurnLimitMicros(unsetCap, 1)).toBeNull()
    expect(resolveEffectiveTurnLimitMicros(0, 1)).toBeNull()
    expect(resolveEffectiveTurnLimitMicros(0.5, unsetCap)).toBe(500_000)
    expect(resolveEffectiveTurnLimitMicros(0.5, -1)).toBeNull()
    expect(resolveEffectiveTurnLimitMicros(1.0, 0.25)).toBe(250_000)

    const writer = makeFakeCapsWriter({
      limitRows: [
        { scope: "workspace", scope_id: WS_ID, period: "day", limit_micros: 500_000, mode: "block" },
        { scope: "workspace", scope_id: WS_ID, period: "month", limit_micros: 300_000, mode: "block" },
        { scope: "user", scope_id: USR_ID, period: "day", limit_micros: 200_000, mode: "block" },
        { scope: "api_key", scope_id: KEY_ID, period: "day", limit_micros: 150_000, mode: "block" },
        { scope: "user", scope_id: "usr_other", period: "day", limit_micros: 1, mode: "block" },
      ],
      ledgerSum: 40_000,
      heldSum: 10_000,
    })
    const now = new Date("2026-12-31T12:00:00.000Z")
    expect(readRemainingCaps(writer, USER_PRINCIPAL, now)).toEqual({ workspace: 250_000, principal: 150_000 })
    expect(readRemainingCaps(writer, API_KEY_PRINCIPAL, now)).toEqual({ workspace: 250_000, principal: 100_000 })
    expect(readRemainingCaps(writer, SYSTEM_PRINCIPAL, now)).toEqual({ workspace: 250_000, principal: 150_000 })
    expect(readRemainingCaps(writer, SHARE_PRINCIPAL, now)).toEqual({ workspace: 250_000, principal: null })
  })

  it("evaluates non-billable routes, missing caps, workspace/principal exhaustion, and safe-multiply overflow", () => {
    const planDecision: RouteDecision = {
      task: "answer.plan",
      ruleId: "r_plan",
      rowVersion: "v1",
      tableVersion: "tv1",
      model: "primary/model",
      fallbacks: [],
      provider: { order: ["LocalProv"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
      params: { temperature: 0, maxOutputTokens: 512 },
      costCeilingUsd: 0,
    }
    const writeDecision: RouteDecision = { ...planDecision, task: "answer.write" }
    const noCapCfg = loadConfig({}).config

    expect(
      evaluateChatLimits(noCapCfg, { plan: planDecision, write: writeDecision }, { workspace: null, principal: null })
        .blocked,
    ).toBeUndefined()

    const billablePlan = { ...planDecision, costCeilingUsd: 0.05 }
    const billableWrite = { ...writeDecision, costCeilingUsd: 0.05 }
    expect(
      evaluateChatLimits(noCapCfg, { plan: billablePlan, write: billableWrite }, { workspace: null, principal: null })
        .blocked?.state,
    ).toBe("budget_unconfigured")

    const okCfg = loadConfig({ CS_CHAT_MAX_USD_PER_TURN: "1", CS_CHAT_MAX_USD_PER_THREAD: "2" }).config
    expect(
      evaluateChatLimits(okCfg, { plan: billablePlan, write: billableWrite }, { workspace: 10_000, principal: null })
        .blocked?.state,
    ).toBe("budget_exhausted")
    expect(
      evaluateChatLimits(okCfg, { plan: billablePlan, write: billableWrite }, { workspace: 500_000, principal: 10_000 })
        .blocked?.state,
    ).toBe("budget_exhausted")
    expect(
      evaluateChatLimits(okCfg, { plan: billablePlan, write: billableWrite }, { workspace: 500_000, principal: 500_000 })
        .blocked,
    ).toBeUndefined()

    const mulOverflowPlan = { ...billablePlan, costCeilingUsd: 5_000_000_000 }
    expect(
      evaluateChatLimits(okCfg, { plan: mulOverflowPlan, write: billableWrite }, { workspace: null, principal: null })
        .blocked?.state,
    ).toBe("budget_exhausted")
  })
})

describe("C6 dispatch gate proof, schema mode, transport privacy, and budget checks", () => {
  it("verifies approved write schemas, dispatch proofs, privacy boundaries, keys, and budget bounds", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-gate-"))
    try {
      mkdirSync(path.join(tmpDir, "prompts"), { recursive: true })
      const planPrompt = "plan prompt"
      const writePrompt = "write prompt"
      writeFileSync(path.join(tmpDir, "prompts", "answer-plan.md"), planPrompt)
      writeFileSync(path.join(tmpDir, "prompts", "answer-write.md"), writePrompt)

      const planPromptSha = nodeHasher.sha256(planPrompt)
      const writePromptSha = nodeHasher.sha256(writePrompt)
      const planSchemaSha = nodeHasher.sha256("plan-schema-v1")
      const writeSchemaSha = nodeHasher.sha256("legacy-write-schema-v1")
      const chatWriteSchemaSha = nodeHasher.sha256("chat-write-schema-v1")
      const bindings: DispatchGateBindings = { configDir: tmpDir, planSchemaSha, writeSchemaSha, chatWriteSchemaSha }

      const planRow = makeRuleRow({
        id: "r_plan",
        task: "answer.plan",
        gate: { id: "g_plan", run: "eval-plan-1", result: "pass" },
      })
      const writeLegacyRow = makeRuleRow({
        id: "r_write_legacy",
        task: "answer.write",
        gate: { id: "g_write", run: "eval-write-1", result: "pass" },
      })
      const writeChatRow = makeRuleRow({
        id: "r_write_chat",
        task: "answer.write",
        gate: { id: "g_write_chat", run: "eval-write-chat-1", result: "pass" },
      })
      const planSummary: RunSummary = {
        schemaVersion: "cs.eval.run/1",
        runId: "eval-plan-1",
        gateId: "g_plan",
        task: "answer.plan",
        model: "primary/model",
        provider: "LocalProv",
        tableVersion: nodeHasher.sha256("placeholder"),
        promptSha256: planPromptSha,
        schemaSha256: planSchemaSha,
        result: "pass",
        metrics: { acc: 1 },
        createdAt: "2026-12-31T00:00:00.000Z",
      }
      const table = buildValidatedTable({
        rows: [planRow, writeLegacyRow],
        summariesByRuleId: new Map([
          ["r_plan", planSummary],
          [
            "r_write_legacy",
            {
              schemaVersion: "cs.eval.run/1",
              runId: "eval-write-1",
              gateId: "g_write",
              task: "answer.write",
              model: "primary/model",
              provider: "LocalProv",
              tableVersion: nodeHasher.sha256("placeholder"),
              promptSha256: writePromptSha,
              schemaSha256: writeSchemaSha,
              result: "pass",
              metrics: { acc: 1 },
              createdAt: "2026-12-31T00:00:00.000Z",
            },
          ],
        ]),
      })
      const chatTable = buildValidatedTable({
        rows: [planRow, writeChatRow],
        summariesByRuleId: new Map([
          ["r_plan", planSummary],
          [
            "r_write_chat",
            {
              schemaVersion: "cs.eval.run/1",
              runId: "eval-write-chat-1",
              gateId: "g_write_chat",
              task: "answer.write",
              model: "primary/model",
              provider: "LocalProv",
              tableVersion: nodeHasher.sha256("placeholder"),
              promptSha256: writePromptSha,
              schemaSha256: chatWriteSchemaSha,
              result: "pass",
              metrics: { acc: 1 },
              createdAt: "2026-12-31T00:00:00.000Z",
            },
          ],
        ]),
      })

      const planDec = makeDecisionFromRow(table.rules[0], table.tableVersion)
      const writeDec = makeDecisionFromRow(table.rules[1], table.tableVersion)
      const chatPlanDec = makeDecisionFromRow(chatTable.rules[0], chatTable.tableVersion)
      const chatWriteDec = makeDecisionFromRow(chatTable.rules[1], chatTable.tableVersion)
      expect(
        resolveApprovedWriteSchemaForDecision({
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          decision: { ...writeDec, tableVersion: "wrong" },
        }),
      ).toBeNull()
      expect(
        resolveApprovedWriteSchemaForDecision({
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          decision: { ...writeDec, ruleId: "missing" },
        }),
      ).toBeNull()
      expect(
        resolveApprovedWriteSchemaForDecision({ ruleTable: table, hasher: nodeHasher, bindings, decision: writeDec }),
      ).toBe("legacy")
      expect(
        resolveApprovedWriteSchemaForDecision({ ruleTable: chatTable, hasher: nodeHasher, bindings, decision: chatWriteDec }),
      ).toBe("chat")
      expect(
        verifyPairProofs({
          ruleTable: table,
          hasher: nodeHasher,
          decisions: { plan: planDec, write: writeDec },
          bindings,
        }),
      ).toEqual({ planVerified: true, writeVerified: false, tableVersion: table.tableVersion })
      expect(
        verifyPairProofs({
          ruleTable: chatTable,
          hasher: nodeHasher,
          decisions: { plan: chatPlanDec, write: chatWriteDec },
          bindings,
        }),
      ).toEqual({ planVerified: true, writeVerified: true, tableVersion: chatTable.tableVersion })

      const readyCap = makeReadyCapability(table.tableVersion, "fp_1")
      const chatReadyCap = makeReadyCapability(chatTable.tableVersion, "fp_1")
      const validCfg = loadConfig({
        CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
        OPENROUTER_API_KEY: "dummy-local-credential",
        CS_CHAT_MAX_USD_PER_TURN: "0.5",
        CS_CHAT_MAX_USD_PER_THREAD: "1",
      }).config

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: { ...readyCap, ready: false, state: "unavailable" },
          task: "answer.plan",
          decision: planDec,
        }),
      ).toMatchObject({ ok: false, code: "unavailable" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
          expectedDestinationFingerprint: "fp_other",
        }),
      ).toMatchObject({ ok: false, code: "destination_changed" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: { ...planDec, tableVersion: "stale_tv" },
        }),
      ).toMatchObject({ ok: false, code: "missing_proof" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: { ...planDec, ruleId: "absent" },
        }),
      ).toMatchObject({ ok: false, code: "unavailable" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
          schemaSha: nodeHasher.sha256("wrong-plan-schema"),
        }),
      ).toMatchObject({ ok: false, code: "missing_proof" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.write",
          decision: writeDec,
        }),
      ).toMatchObject({ ok: false, code: "missing_proof" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: chatTable,
          hasher: nodeHasher,
          bindings,
          capability: chatReadyCap,
          task: "answer.write",
          decision: chatWriteDec,
          schemaSha: nodeHasher.sha256("unapproved-write-schema"),
        }),
      ).toMatchObject({ ok: false, code: "missing_proof" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: chatTable,
          hasher: nodeHasher,
          bindings,
          capability: chatReadyCap,
          task: "answer.write",
          decision: chatWriteDec,
        }),
      ).toMatchObject({ ok: true, attemptMicros: 50_000 })

      const localOnlyRemoteCfg = loadConfig({
        CS_PRIVACY_LEVEL: "local_only",
        CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
      }).config
      expect(
        evaluateDispatchGate({
          config: localOnlyRemoteCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
        }),
      ).toMatchObject({ ok: false, code: "blocked_privacy" })

      const localOnlyLoopbackCfg = loadConfig({
        CS_PRIVACY_LEVEL: "local_only",
        CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
      }).config
      expect(
        evaluateDispatchGate({
          config: localOnlyLoopbackCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
        }),
      ).toMatchObject({ ok: false, code: "blocked_privacy" })

      const missingKeyCfg = loadConfig({
        CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
        CS_CHAT_MAX_USD_PER_TURN: "1",
        CS_CHAT_MAX_USD_PER_THREAD: "2",
      }).config
      expect(
        evaluateDispatchGate({
          config: missingKeyCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
        }),
      ).toMatchObject({ ok: false, code: "missing_key" })

      expect(
        evaluateDispatchGate({
          config: loadConfig({
            CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
            OPENROUTER_API_KEY: "dummy-local-credential",
          }).config,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
        }),
      ).toMatchObject({ ok: false, code: "budget_unconfigured" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: { ...planDec, costCeilingUsd: 9_007_199_255 },
        }),
      ).toMatchObject({ ok: false, code: "budget_exhausted" })

      expect(
        evaluateDispatchGate({
          config: loadConfig({
            CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
            OPENROUTER_API_KEY: "dummy-local-credential",
            CS_CHAT_MAX_USD_PER_TURN: "0.01",
            CS_CHAT_MAX_USD_PER_THREAD: "0.01",
          }).config,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: planDec,
        }),
      ).toMatchObject({ ok: false, code: "budget_exhausted" })

      expect(
        evaluateDispatchGate({
          config: validCfg,
          ruleTable: table,
          hasher: nodeHasher,
          bindings,
          capability: readyCap,
          task: "answer.plan",
          decision: { ...planDec, costCeilingUsd: 0 },
        }),
      ).toMatchObject({ ok: true, attemptMicros: 0 })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

const identity = <T>(v: T): T => v

describe("C6 gateway fallback, quarantine, retries, schema errors, cancellation, and usage meter", () => {
  it("handles route errors, unknown dispatch quarantine, HTTP fallback, and STT hashing", async () => {
    const planRow = makeRuleRow({ id: "r_plan", task: "answer.plan" })
    const sttRow = makeRuleRow({ id: "r_stt", task: "stt", fallbacks: [], validated: false })
    const table = buildValidatedTable({ rows: [planRow, sttRow] })
    const store = createMemoryUsageStore()
    const clock = { now: () => new Date("2026-12-31T00:00:00.000Z") }
    const meter = createUsageMeter({ store, clock, idGen: makeIdGen() })
    const baseReq = {
      workspaceId: WS_ID,
      task: "answer.plan" as const,
      inputs: {},
      constraints: { privacy: "zdr" as const, maxCostUsd: 1 },
      jobId: JOB_ID,
    }
    const chatPayload = { kind: "chat" as const, messages: [{ role: "user" as const, content: "hi" }] }
    const outcomes: string[] = []
    const onDispatchOutcome = ({ outcome }: { readonly outcome: string }) => {
      outcomes.push(outcome)
      return Promise.resolve()
    }
    let mode: TestTransportMode = "unknown"
    const gateway = createGateway({
      table,
      transport: createTestTransport(() => mode),
      meter,
      hasher: nodeHasher,
      clock,
      idGen: makeIdGen(),
      role: "web",
    })

    await expect(
      gateway.call({ ...baseReq, task: "embed.text" }, chatPayload, identity, {
        signal: new AbortController().signal,
        reservation: await reserveOrThrow(meter),
      }),
    ).rejects.toThrow(GatewayError)

    await expect(
      gateway.call(baseReq, chatPayload, identity, {
        signal: new AbortController().signal,
        reservation: await reserveOrThrow(meter),
        onDispatchOutcome,
      }),
    ).rejects.toThrow(/quarantined/)
    expect(outcomes).toContain("unknown")

    mode = "http_fallback"
    const fallbackRes = await gateway.call(baseReq, chatPayload, identity, {
      signal: new AbortController().signal,
      reservation: await reserveOrThrow(meter),
      onDispatchOutcome,
    })
    expect(fallbackRes.value).toEqual({ ok: true })
    expect(outcomes).toContain("failed")
    expect(outcomes).toContain("settled")

    mode = "stt"
    const sttRes = await gateway.call(
      { ...baseReq, task: "stt" },
      { kind: "stt", audioBytes: new Uint8Array([1, 2, 3]) },
      identity,
      { signal: new AbortController().signal, reservation: await reserveOrThrow(meter, "stt", 1_000) },
    )
    expect(sttRes.value).toEqual({ text: "hello" })
  })

  it("handles schema errors with settlement, stale recordings, retry caps, cancellation, and deadlines", async () => {
    const planRow = makeRuleRow({ id: "r_plan", task: "answer.plan" })
    const table = buildValidatedTable({ rows: [planRow] })
    const store = createMemoryUsageStore()
    let nowMs = Date.parse("2026-12-31T00:00:00.000Z")
    const clock = {
      now: () => new Date(nowMs),
      sleep: (ms: number) => {
        nowMs += ms
        return Promise.resolve()
      },
    }
    const meter = createUsageMeter({ store, clock, idGen: makeIdGen() })
    const reserveAttempt = () => meter.reserve(USER_PRINCIPAL, JOB_ID, "answer.plan", 50_000)
    const baseReq = {
      workspaceId: WS_ID,
      task: "answer.plan" as const,
      inputs: {},
      constraints: { privacy: "zdr" as const, maxCostUsd: 1 },
      jobId: JOB_ID,
    }
    const chatPayload = { kind: "chat" as const, messages: [{ role: "user" as const, content: "hi" }] }
    let mode: TestTransportMode = "schema_fail"
    const gateway = createGateway({
      table,
      transport: createTestTransport(() => mode),
      meter,
      hasher: nodeHasher,
      clock,
      idGen: makeIdGen(),
      role: "web",
    })

    await expect(
      gateway.call(
        baseReq,
        chatPayload,
        () => {
          throw new Error("bad json")
        },
        {
          signal: new AbortController().signal,
          reservation: await reserveOrThrow(meter),
          reserveAttempt,
        },
      ),
    ).rejects.toThrow(/schema validation/)

    mode = "stale"
    await expect(
      gateway.call(baseReq, chatPayload, identity, {
        signal: new AbortController().signal,
        reservation: await reserveOrThrow(meter),
      }),
    ).rejects.toThrow(/stale/)

    mode = "retry_cap"
    const retryOpts: AskCallOptions = {
      signal: new AbortController().signal,
      reservation: await reserveOrThrow(meter),
      attemptLimits: { remainingCalls: 4, maxRetries: 1 },
      reserveAttempt,
    }
    await expect(gateway.call(baseReq, chatPayload, identity, retryOpts)).rejects.toThrow(AskCap)

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      gateway.call(baseReq, chatPayload, identity, {
        signal: aborted.signal,
        reservation: await reserveOrThrow(meter),
      }),
    ).rejects.toThrow(/canceled/)

    await expect(
      gateway.call(baseReq, chatPayload, identity, {
        signal: new AbortController().signal,
        reservation: await reserveOrThrow(meter),
        deadlineMs: 0,
      }),
    ).rejects.toThrow(/deadline exceeded/)
  })

  it("enforces job budgets, thread budgets across sibling jobs, principal attribution, and expiry reaping", async () => {
    const store = createMemoryUsageStore()
    let nowMs = Date.parse("2026-12-31T00:00:00.000Z")
    const meter = createUsageMeter({
      store,
      clock: { now: () => new Date(nowMs) },
      idGen: makeIdGen(),
      reservationTtlMs: 1_000,
    })

    store.setJobBudget(WS_ID, JOB_ID, 100_000)
    const r1 = await meter.reserve(API_KEY_PRINCIPAL, JOB_ID, "answer.plan", 60_000)
    expect(r1.ok).toBe(true)
    const r2 = await meter.reserve(SYSTEM_PRINCIPAL, JOB_ID, "answer.plan", 50_000)
    expect(r2).toEqual({ ok: false, reason: "job_budget", remainingMicros: 40_000 })

    const rThreadDenied = await meter.reserve(SHARE_PRINCIPAL, JOB_SIB_ID, "answer.write", 50_000, {
      threadBudget: { limitMicros: 100_000, siblingJobIds: [JOB_ID] },
    })
    expect(rThreadDenied).toEqual({ ok: false, reason: "thread_budget", remainingMicros: 40_000 })

    expect(store.getJobBudgetState(WS_ID, JOB_ID)).toEqual({
      budgetMicros: 100_000,
      spentMicros: 0,
      heldMicros: 60_000,
    })

    if (!r1.ok) return
    const sampleCall: CallRecord = {
      id: "ldg_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ldg">,
      workspaceId: WS_ID,
      userId: USR_ID,
      apiKeyId: KEY_ID,
      jobId: JOB_ID,
      askId: null,
      requestId: "req-1",
      task: "answer.plan",
      source: "job",
      ruleTableVersion: "tv1",
      ruleId: "r1",
      modelRequested: "m1",
      modelActual: "m1",
      providerActual: "p1",
      fallbackReason: null,
      inputTokens: 1,
      outputTokens: 1,
      images: null,
      audioMs: null,
      latencyMs: 5,
      cacheHit: false,
      cacheKey: null,
      promptSha: null,
      schemaSha: null,
      costMicros: 20_000,
      costSource: "estimated",
      status: "ok",
      createdAt: new Date(nowMs).toISOString(),
    }
    await meter.settle(r1.reservation, sampleCall)
    expect(store.listLedger(WS_ID)).toHaveLength(1)
    expect(store.listReservations(WS_ID)[0].state).toBe("settled")

    const rExp = await meter.reserve(USER_PRINCIPAL, JOB_SIB_ID, "answer.plan", 10_000)
    expect(rExp.ok).toBe(true)
    nowMs += 2_000
    expect(await meter.reapExpired()).toBe(1)
    expect(await meter.reapExpired()).toBe(0)
  })

  it("validates rule table rejection paths and task capability requirements", () => {
    const baseInput = {
      rawTable: { schemaVersion: "cs.routes/1", date: "2026-12-31", rules: [] },
      catalog: {
        date: "2026-12-31",
        models: [{ id: "m/1", providers: ["P"], capabilities: [], contextLength: 1024, zdr: true }],
      },
      prices: { date: "2026-12-31", models: { "m/1": { inputPerMTokUsd: 1, outputPerMTokUsd: 1 } } },
      stageMap: makeStageMap(),
      runSummaries: {},
      hasher: nodeHasher,
    }
    expect(() => validateRuleTable({ ...baseInput, rawTable: { bad: true } })).toThrow(RuleTableValidationError)
    expect(() =>
      validateRuleTable({ ...baseInput, rawTable: { ...baseInput.rawTable, candidate: true } }),
    ).toThrow(RuleTableValidationError)
    expect(() =>
      validateRuleTable({ ...baseInput, rawTable: { ...baseInput.rawTable, measure: true } }),
    ).toThrow(RuleTableValidationError)
    expect(() => validateRuleTable({ ...baseInput, stageMap: null })).toThrow(RuleTableValidationError)
    expect(() => validateRuleTable({ ...baseInput, catalog: null })).toThrow(RuleTableValidationError)
    expect(() => validateRuleTable({ ...baseInput, prices: null })).toThrow(RuleTableValidationError)
    expect(() =>
      validateRuleTable({
        ...baseInput,
        rawTable: { ...baseInput.rawTable, rules: [{ ...makeRuleRow({ model: "m/1", fallbacks: [] }), models: [] }] },
      }),
    ).toThrow(RuleTableValidationError)
    expect(() =>
      validateRuleTable({
        ...baseInput,
        rawTable: {
          ...baseInput.rawTable,
          rules: [{ ...makeRuleRow({ model: "m/1", fallbacks: [] }), errorAbs: 0.1 }],
        },
      }),
    ).toThrow(RuleTableValidationError)
    expect(() =>
      validateRuleTable({
        ...baseInput,
        rawTable: {
          ...baseInput.rawTable,
          rules: [{ ...makeRuleRow({ model: "openrouter/auto", fallbacks: [] }), task: "stt", validated: false }],
        },
      }),
    ).toThrow(RuleTableValidationError)
    expect(() =>
      validateRuleTable({
        ...baseInput,
        rawTable: {
          ...baseInput.rawTable,
          rules: [makeRuleRow({ task: "stt", model: "m/1", fallbacks: [] })],
        },
      }),
    ).toThrow(RuleTableValidationError)

    expect(getRequiredCapabilitiesForTask("embed.text")).toEqual(["embeddings"])
    expect(getRequiredCapabilitiesForTask("embed.image")).toEqual(["embeddings"])
    expect(getRequiredCapabilitiesForTask("rerank")).toEqual(["rerank"])
    expect(getRequiredCapabilitiesForTask("stt")).toEqual(["stt"])
    expect(getRequiredCapabilitiesForTask("tts")).toEqual(["tts"])
    expect(getRequiredCapabilitiesForTask("answer.plan")).toEqual([])
  })
})
