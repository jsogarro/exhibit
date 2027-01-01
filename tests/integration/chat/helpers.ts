import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import type { TestContext } from "vitest"
import { z } from "zod"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { nodeHasher } from "../../../core/adapters/hash"
import { findHighestRouteTableFile } from "../../../core/adapters/rule-table-fs/load"
import { compose, type ComposeOverrides } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"
import { RawRuleTableSchema, type RuleRow, type RunSummary } from "../../../core/domain/ai/rule-table"
import { AnswerDraftSchema, ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { PlanSchema } from "../../../core/domain/answer/plan.schema"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"

const TASK_PLAN = "answer.plan" as const
const TASK_WRITE = "answer.write" as const

export interface ChatRouteFixtureOptions {
  readonly rules: readonly RuleRow[]
  readonly summaryMode?: "authentic" | "fixture" | "mismatch_table" | "mismatch_prompt" | "empty_metrics"
  readonly omitPromptFile?: "answer-plan.md" | "answer-write.md"
  readonly writeSchemaMode?: "chat" | "legacy"
}

export function makeRemoteAnswerRules(): readonly RuleRow[] {
  return [
    {
      id: "chat-answer-plan-v1",
      task: TASK_PLAN,
      when: { capabilities: ["json_schema"] },
      model: "google/gemini-2.5-flash-lite",
      fallbacks: ["google/gemini-3.1-flash-lite"],
      provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 4096 },
      costCeilingUsd: 0.05,
      gate: { id: "AC-139", run: "eval-chat-plan-2027-01-01", result: "pass" },
    },
    {
      id: "chat-answer-write-v1",
      task: TASK_WRITE,
      when: { capabilities: ["json_schema"] },
      model: "google/gemini-2.5-flash-lite",
      fallbacks: ["google/gemini-3.1-flash-lite"],
      provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 4096 },
      costCeilingUsd: 0.05,
      gate: { id: "AC-139", run: "eval-chat-write-2027-01-01", result: "pass" },
    },
  ]
}

export function makeLocalAnswerRules(): readonly RuleRow[] {
  return [
    {
      id: "chat-answer-plan-local-v1",
      task: TASK_PLAN,
      when: { capabilities: ["json_schema"], privacyAtLeast: "local_only" },
      model: "local/llama-3.2-vision",
      fallbacks: [],
      provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
      params: { temperature: 0, maxOutputTokens: 4096 },
      costCeilingUsd: 0,
      gate: { id: "AC-139", run: "eval-chat-plan-local-2027-01-01", result: "pass" },
    },
    {
      id: "chat-answer-write-local-v1",
      task: TASK_WRITE,
      when: { capabilities: ["json_schema"], privacyAtLeast: "local_only" },
      model: "local/llama-3.2-vision",
      fallbacks: [],
      provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
      params: { temperature: 0, maxOutputTokens: 4096 },
      costCeilingUsd: 0,
      gate: { id: "AC-139", run: "eval-chat-write-local-2027-01-01", result: "pass" },
    },
  ]
}

function buildRunSummary(params: {
  readonly row: RuleRow
  readonly tableVersion: string
  readonly promptsDir: string
  readonly mode: NonNullable<ChatRouteFixtureOptions["summaryMode"]>
  readonly writeSchemaMode?: "chat" | "legacy"
}): RunSummary {
  const { row, tableVersion, promptsDir, mode, writeSchemaMode = "chat" } = params
  const isPlan = row.task === TASK_PLAN
  const promptSha = nodeHasher.sha256(readFileSync(path.join(promptsDir, isPlan ? "answer-plan.md" : "answer-write.md"), "utf8"))
  const writeSchema = writeSchemaMode === "legacy" ? AnswerDraftSchema : ChatAnswerDraftSchema
  const schemaSha = nodeHasher.sha256(JSON.stringify(z.toJSONSchema(isPlan ? PlanSchema : writeSchema)))
  const base: RunSummary = {
    schemaVersion: "cs.eval.run/1",
    runId: row.gate?.run ?? "eval-unknown",
    gateId: row.gate?.id ?? "AC-139",
    task: row.task,
    model: row.model,
    provider: row.provider.order[0],
    tableVersion,
    promptSha256: promptSha,
    schemaSha256: schemaSha,
    result: "pass",
    metrics: { schemaConformance: 1, citationAccuracy: 1 },
    createdAt: "2027-01-01T00:00:00Z",
  }
  if (mode === "fixture") return { ...base, tableVersion: "0".repeat(64), promptSha256: "a".repeat(64), schemaSha256: "b".repeat(64), metrics: {} }
  if (mode === "mismatch_table") return { ...base, tableVersion: nodeHasher.sha256("other-table-version") }
  if (mode === "mismatch_prompt") return { ...base, promptSha256: nodeHasher.sha256("other-prompt-version") }
  if (mode === "empty_metrics") return { ...base, metrics: {} }
  return base
}

function materializeFixtureConfig(root: string, fixture: ChatRouteFixtureOptions): string {
  const cfgDir = path.join(root, "config")
  const runsDir = path.join(root, "eval", "runs")
  cpSync(path.join(process.cwd(), "config"), cfgDir, { recursive: true })
  mkdirSync(runsDir, { recursive: true })
  const mode = fixture.summaryMode ?? "authentic"
  const rules = fixture.rules.map((r) => (mode === "fixture" && r.gate ? { ...r, gate: { ...r.gate, run: `fixture-${r.id}` } } : r))
  const tableVersion = computeTableVersion(rules.map((r) => ({ ...r, rowVersion: computeRowVersion(r, nodeHasher) })), nodeHasher)
  const promptsDir = path.join(cfgDir, "prompts")
  for (const row of rules) {
    if (!row.gate) continue
    const summary = buildRunSummary({ row, tableVersion, promptsDir, mode, writeSchemaMode: fixture.writeSchemaMode })
    writeFileSync(path.join(runsDir, `${row.gate.run}.json`), JSON.stringify(summary, null, 2))
  }
  if (fixture.omitPromptFile) rmSync(path.join(promptsDir, fixture.omitPromptFile), { force: true })
  writeFileSync(
    path.join(cfgDir, "routes", "routes-2027-01-01.1.json"),
    JSON.stringify({ schemaVersion: "cs.routes/1", date: "2027-01-01", catalogFile: "catalog-2026-12-26.json", pricesFile: "prices-2026-12-26.json", rules }, null, 2),
  )
  return cfgDir
}

/** Test-only synthetic Chat route proofs for an isolated temporary config directory (never a real evaluation). */
export function addSyntheticChatProofsToTempConfig(configDir: string, runsDir: string): void {
  const routeFilePath = findHighestRouteTableFile(path.join(configDir, "routes"))
  const raw = JSON.parse(readFileSync(routeFilePath, "utf8")) as Record<string, unknown>
  const existingRules = Array.isArray(raw.rules) ? (raw.rules as readonly Record<string, unknown>[]) : []
  const answerRules = makeRemoteAnswerRules()
  const mergedRaw = {
    ...raw,
    rules: [
      ...existingRules.filter((r) => r.task !== TASK_PLAN && r.task !== TASK_WRITE),
      ...answerRules,
    ],
  }
  const parsed = RawRuleTableSchema.parse(mergedRaw)
  const tableVersion = computeTableVersion(
    parsed.rules.map((r) => ({ ...r, rowVersion: computeRowVersion(r, nodeHasher) })),
    nodeHasher,
  )
  const promptsDir = path.join(configDir, "prompts")
  mkdirSync(runsDir, { recursive: true })
  for (const row of answerRules) {
    if (!row.gate) continue
    const summary = buildRunSummary({ row, tableVersion, promptsDir, mode: "authentic" })
    writeFileSync(path.join(runsDir, `${row.gate.run}.json`), JSON.stringify(summary, null, 2))
  }
  writeFileSync(routeFilePath, `${JSON.stringify(mergedRaw, null, 2)}\n`, "utf8")
}

export async function createChatHarness(
  ctx: TestContext,
  options: { readonly fixture?: ChatRouteFixtureOptions; readonly config?: Record<string, string | undefined>; readonly overrides?: ComposeOverrides } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-c1-chat-"))
  ctx.onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const dataRoot = path.join(root, "data")
  const clock = options.overrides?.clock ?? { now: () => new Date("2027-01-01T12:00:00.000Z") }
  await prepareDataRoot(dataRoot, { clock, migrationsDir: path.join(process.cwd(), "migrations") })

  const configDir = options.fixture ? materializeFixtureConfig(root, options.fixture) : path.join(process.cwd(), "config")
  const rawEnv: Record<string, string> = { CS_DATA_ROOT: dataRoot, CS_CONFIG_DIR: configDir }
  for (const [k, v] of Object.entries(options.config ?? {})) {
    if (v !== undefined) rawEnv[k] = v
  }
  const { config } = loadConfig(rawEnv)
  const container = compose(config, {
    clock,
    gatewayTransport: { send: () => Promise.reject(new Error("Unexpected gateway request")) },
    ...options.overrides,
  })
  ctx.onTestFinished(() => container.close())

  const principal = await container.localPrincipal.getLocalPrincipal()
  const writer = (container.catalog as SqliteCatalogStore).writer
  const dispatch = createV1Dispatcher({ routes: V1_ROUTES, container, port: "3000", getLocalToken: () => TEST_TOKEN })
  const callApi = (method: string, routePath: string, input: { readonly body?: unknown; readonly headers?: Record<string, string> } = {}) =>
    dispatch(
      new Request(`http://127.0.0.1:3000${routePath}`, {
        method,
        headers: authHeaders({
          ...(input.body === undefined ? {} : { "content-type": "application/json" }),
          ...(method === "POST" ? { "idempotency-key": crypto.randomUUID() } : {}),
          ...input.headers,
        }),
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      }),
    )

  return { container, principal, writer, callApi, configDir }
}
