import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { createSqliteUsageStore } from "../../../core/adapters/gateway-openrouter/usage-sqlite"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createGateway } from "../../../core/application/ai/gateway"
import { createUsageMeter } from "../../../core/application/usage/meter"
import type { Id } from "../../../core/domain/ids"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import { TASKS } from "../../../core/domain/ai/tasks"

const FIXED_NOW = new Date("2027-01-01T00:00:00.000Z")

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

async function setupSqliteMeter() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-c1-budget-"))
  const clock = { now: () => FIXED_NOW, sleep: () => Promise.resolve() }
  const idGen = createNodeIdGen(clock)
  const prep = await prepareDataRoot(dir, { clock, migrationsDir: path.join(process.cwd(), "migrations") })
  const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), role: "worker", busyTimeoutMs: 5_000, clock, idGen })
  const meter = createUsageMeter({ store: createSqliteUsageStore(store.writer), clock, idGen })
  const principal = {
    kind: "user" as const,
    userId: prep.localUserId,
    workspaceId: prep.defaultWorkspaceId,
    role: "owner" as const,
    via: "local" as const,
  }
  const createJob = async (budgetMicros: number) => {
    const jobId = idGen.next("job")
    const nowIso = FIXED_NOW.toISOString()
    await store.writer.write((db) => {
      db.prepare(
        `insert into job (workspace_id,id,type,state,run_after,max_attempts,idempotency_key,payload_json,budget_micros,spent_micros,created_at,updated_at)
         values (?,?,'ask.run','leased',?,1,?,?,?,0,?,?)`,
      ).run(principal.workspaceId, jobId, nowIso, jobId, "{}", budgetMicros, nowIso, nowIso)
    })
    return jobId
  }
  return {
    dir,
    clock,
    idGen,
    store,
    meter,
    principal,
    createJob,
    cleanup: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makeFallbackRuleTable() {
  const summary = {
    schemaVersion: "cs.eval.run/1" as const,
    runId: "eval-plan-budget-1",
    gateId: "AC-139",
    task: "answer.plan" as const,
    model: "google/gemini-2.5-flash-lite",
    provider: "Google AI Studio",
    tableVersion: nodeHasher.sha256("t1"),
    promptSha256: nodeHasher.sha256("p1"),
    schemaSha256: nodeHasher.sha256("s1"),
    result: "pass" as const,
    metrics: { ok: 1 },
    createdAt: FIXED_NOW.toISOString(),
  }
  return validateRuleTable({
    rawTable: {
      schemaVersion: "cs.routes/1",
      date: "2027-01-01",
      rules: [
        {
          id: "answer-plan-1",
          task: "answer.plan",
          when: { capabilities: ["json_schema"] },
          model: "google/gemini-2.5-flash-lite",
          fallbacks: ["google/gemini-3.1-flash-lite"],
          provider: { order: ["Google AI Studio"], allowFallbacks: false, dataCollection: "deny", zdr: true },
          params: { temperature: 0, maxOutputTokens: 4096 },
          costCeilingUsd: 0.05,
          gate: { id: "AC-139", run: summary.runId, result: "pass" },
        },
      ],
    },
    catalog: {
      date: "2027-01-01",
      models: [
        { id: "google/gemini-2.5-flash-lite", providers: ["Google AI Studio"], capabilities: ["json_schema"], contextLength: 1048576, zdr: true },
        { id: "google/gemini-3.1-flash-lite", providers: ["Google AI Studio"], capabilities: ["json_schema"], contextLength: 1048576, zdr: true },
      ],
    },
    prices: {
      date: "2027-01-01",
      models: {
        "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
        "google/gemini-3.1-flash-lite": { inputPerMTokUsd: 0.25, outputPerMTokUsd: 1.5 },
      },
    },
    stageMap: makeStageMap(),
    runSummaries: { [summary.runId]: summary },
    hasher: nodeHasher,
    mode: "runtime",
  })
}

describe("per-attempt atomic finite budget reservations", () => {
  it("enforces thread budget atomically across concurrent racing reservations and sibling jobs", async () => {
    const ctx = await setupSqliteMeter()
    try {
      const job1 = await ctx.createJob(100_000)
      const job2 = await ctx.createJob(100_000)
      const threadScope = { limitMicros: 70_000, siblingJobIds: [job1, job2] as readonly Id<"job">[] }

      const [r1, r2] = await Promise.all([
        ctx.meter.reserve(ctx.principal, job1, "answer.plan", 50_000, { threadBudget: threadScope }),
        ctx.meter.reserve(ctx.principal, job2, "answer.plan", 50_000, { threadBudget: threadScope }),
      ])
      const granted = [r1, r2].filter((r) => r.ok)
      const denied = [r1, r2].filter((r) => !r.ok)
      expect(granted).toHaveLength(1)
      expect(denied).toHaveLength(1)
      if (!denied[0]?.ok) {
        expect(denied[0]?.reason).toBe("thread_budget")
        expect(denied[0]?.remainingMicros).toBe(20_000)
      }
      if (granted[0]?.ok) {
        await ctx.meter.release(granted[0].reservation)
      }
      const afterRelease = await ctx.meter.reserve(ctx.principal, job2, "answer.plan", 50_000, {
        threadBudget: threadScope,
      })
      expect(afterRelease.ok).toBe(true)
      if (afterRelease.ok) await ctx.meter.release(afterRelease.reservation)
    } finally {
      ctx.cleanup()
    }
  })

  it("releases failed attempt hold and atomically re-reserves before fallback or retry, stopping with zero new dispatches on cap", async () => {
    const ctx = await setupSqliteMeter()
    try {
      const jobId = await ctx.createJob(100_000)
      const table = makeFallbackRuleTable()

      // First attempt fails with schema_invalid; while falling back to hop 1, workspace cap is tightened to 10_000 micros.
      const transport = createFakeGatewayTransport(async () => {
        await ctx.store.writer.write((db) => {
          db.prepare(
            "insert or replace into usage_limit (workspace_id,scope,scope_id,period,limit_micros,mode) values (?,'workspace',?,'day',10000,'block')",
          ).run(ctx.principal.workspaceId, ctx.principal.workspaceId)
        })
        return {
          kind: "ok",
          payload: { text: "not-json", finishReason: "STOP" },
          actualModel: "google/gemini-2.5-flash-lite",
          actualProvider: "Google AI Studio",
          inputTokens: 100,
          outputTokens: 20,
          providerCostUsd: 0.001,
          latencyMs: 10,
        }
      })
      const gateway = createGateway({
        table,
        transport,
        meter: ctx.meter,
        hasher: nodeHasher,
        clock: ctx.clock,
        idGen: ctx.idGen,
        role: "worker",
      })
      const firstHold = await ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000)
      expect(firstHold.ok).toBe(true)
      if (!firstHold.ok) return

      await expect(
        gateway.call(
          {
            workspaceId: ctx.principal.workspaceId,
            jobId,
            task: "answer.plan",
            inputs: {},
            constraints: { privacy: "no_train", maxCostUsd: 1 },
          },
          { kind: "chat", messages: [{ role: "user", content: "q" }] },
          (raw) => JSON.parse(String((raw as { text?: string }).text ?? "")),
          {
            signal: new AbortController().signal,
            reservation: firstHold.reservation,
            reserveAttempt: () => ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000),
          },
        ),
      ).rejects.toThrow(/budget/i)

      // Must stop before fallback hop 1 (only 1 transport request) and leave zero held reservations
      expect(transport.requests).toHaveLength(1)
      const openHolds = ctx.store.writer.readOnly((db) =>
        db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(ctx.principal.workspaceId),
      )
      expect(openHolds).toEqual([])
    } finally {
      ctx.cleanup()
    }
  })

  it("settles reported cost once on parse failure and blocks fallback when remaining job budget is below ceiling", async () => {
    const ctx = await setupSqliteMeter()
    try {
      const jobId = await ctx.createJob(60_000)
      const table = makeFallbackRuleTable()
      const transport = createFakeGatewayTransport(() => ({
        kind: "ok",
        payload: { text: "{invalid-json", finishReason: "STOP" },
        actualModel: "google/gemini-2.5-flash-lite",
        actualProvider: "Google AI Studio",
        inputTokens: 1_000,
        outputTokens: 500,
        providerCostUsd: 0.04,
        latencyMs: 12,
      }))
      const gateway = createGateway({
        table,
        transport,
        meter: ctx.meter,
        hasher: nodeHasher,
        clock: ctx.clock,
        idGen: ctx.idGen,
        role: "worker",
      })
      const firstHold = await ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000)
      expect(firstHold.ok).toBe(true)
      if (!firstHold.ok) return

      await expect(
        gateway.call(
          {
            workspaceId: ctx.principal.workspaceId,
            jobId,
            task: "answer.plan",
            inputs: {},
            constraints: { privacy: "no_train", maxCostUsd: 1 },
          },
          { kind: "chat", messages: [{ role: "user", content: "q" }] },
          (raw) => JSON.parse(String((raw as { text?: string }).text ?? "")),
          {
            signal: new AbortController().signal,
            reservation: firstHold.reservation,
            reserveAttempt: () => ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000),
          },
        ),
      ).rejects.toThrow(/budget/i)

      expect(transport.requests).toHaveLength(1)
      const ledger = ctx.store.writer.readOnly((db) =>
        db.prepare("select status, fallback_reason, cost_micros from usage_ledger where workspace_id=? and job_id=?")
          .all(ctx.principal.workspaceId, jobId),
      )
      expect(ledger).toEqual([{ status: "error", fallback_reason: "schema_invalid", cost_micros: 40_000 }])
      const jobRow = ctx.store.writer.readOnly((db) =>
        db.prepare("select spent_micros from job where workspace_id=? and id=?").get(ctx.principal.workspaceId, jobId) as { spent_micros: number },
      )
      expect(jobRow.spent_micros).toBe(40_000)
      const openHolds = ctx.store.writer.readOnly((db) =>
        db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(ctx.principal.workspaceId),
      )
      expect(openHolds).toEqual([])
    } finally {
      ctx.cleanup()
    }
  })

  it("releases the newly acquired reservation when canceled right after acquireNextAttemptHold with attemptLimits", async () => {
    const ctx = await setupSqliteMeter()
    try {
      const jobId = await ctx.createJob(200_000)
      const table = makeFallbackRuleTable()
      const controller = new AbortController()
      const transport = createFakeGatewayTransport(() => ({
        kind: "ok",
        payload: { text: "{invalid-json", finishReason: "STOP" },
        actualModel: "google/gemini-2.5-flash-lite",
        actualProvider: "Google AI Studio",
        inputTokens: 100,
        outputTokens: 10,
        providerCostUsd: 0.001,
        latencyMs: 5,
      }))
      const gateway = createGateway({
        table,
        transport,
        meter: ctx.meter,
        hasher: nodeHasher,
        clock: ctx.clock,
        idGen: ctx.idGen,
        role: "worker",
      })
      const firstHold = await ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000)
      expect(firstHold.ok).toBe(true)
      if (!firstHold.ok) return

      await expect(
        gateway.call(
          {
            workspaceId: ctx.principal.workspaceId,
            jobId,
            task: "answer.plan",
            inputs: {},
            constraints: { privacy: "no_train", maxCostUsd: 1 },
          },
          { kind: "chat", messages: [{ role: "user", content: "q" }] },
          (raw) => JSON.parse(String((raw as { text?: string }).text ?? "")),
          {
            signal: controller.signal,
            reservation: firstHold.reservation,
            attemptLimits: { remainingCalls: 6, maxRetries: 2 },
            reserveAttempt: async () => {
              const next = await ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000)
              controller.abort()
              return next
            },
          } as Parameters<typeof gateway.call>[3],
        ),
      ).rejects.toThrow(/canceled/i)

      expect(transport.requests).toHaveLength(1)
      const openHolds = ctx.store.writer.readOnly((db) =>
        db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(ctx.principal.workspaceId),
      )
      expect(openHolds).toEqual([])
    } finally {
      ctx.cleanup()
    }
  })

  it("preserves legacy single-reservation hold across hop 0 parse failure into fallback hop 1 when reserveAttempt is not provided", async () => {
    const ctx = await setupSqliteMeter()
    try {
      const jobId = await ctx.createJob(200_000)
      const table = makeFallbackRuleTable()
      const holdStatesDuringDispatch: string[] = []
      const transport = createFakeGatewayTransport((req) => {
        const row = ctx.store.writer.readOnly((db) =>
          db.prepare("select state from usage_reservation where workspace_id=? and job_id=?").get(ctx.principal.workspaceId, jobId) as { state: string },
        )
        holdStatesDuringDispatch.push(row.state)
        if (req.hopIndex === 0) {
          return {
            kind: "ok",
            payload: { text: "{invalid", finishReason: "STOP" },
            actualModel: "google/gemini-2.5-flash-lite",
            actualProvider: "Google AI Studio",
            inputTokens: 100,
            outputTokens: 20,
            providerCostUsd: 0.002,
            latencyMs: 5,
          }
        }
        return {
          kind: "ok",
          payload: { text: JSON.stringify({ ok: true }), finishReason: "STOP" },
          actualModel: "google/gemini-3.1-flash-lite",
          actualProvider: "Google AI Studio",
          inputTokens: 100,
          outputTokens: 20,
          providerCostUsd: 0.003,
          latencyMs: 7,
        }
      })
      const gateway = createGateway({
        table,
        transport,
        meter: ctx.meter,
        hasher: nodeHasher,
        clock: ctx.clock,
        idGen: ctx.idGen,
        role: "worker",
      })
      const hold = await ctx.meter.reserve(ctx.principal, jobId, "answer.plan", 50_000)
      expect(hold.ok).toBe(true)
      if (!hold.ok) return

      const res = await gateway.call(
        {
          workspaceId: ctx.principal.workspaceId,
          jobId,
          task: "answer.plan",
          inputs: {},
          constraints: { privacy: "no_train", maxCostUsd: 1 },
        },
        { kind: "chat", messages: [{ role: "user", content: "q" }] },
        (raw) => JSON.parse(String((raw as { text?: string }).text ?? "")) as { ok: boolean },
        { signal: new AbortController().signal, reservation: hold.reservation },
      )
      expect(res.value).toEqual({ ok: true })
      expect(holdStatesDuringDispatch).toEqual(["held", "held"])
      const finalHold = ctx.store.writer.readOnly((db) =>
        db.prepare("select state from usage_reservation where workspace_id=? and id=?").get(ctx.principal.workspaceId, hold.reservation.id) as { state: string },
      )
      expect(finalHold.state).toBe("settled")
      const ledger = ctx.store.writer.readOnly((db) =>
        db.prepare("select status, cost_micros from usage_ledger where workspace_id=? and job_id=? order by rowid").all(ctx.principal.workspaceId, jobId),
      )
      expect(ledger).toEqual([
        { status: "error", cost_micros: 2_000 },
        { status: "ok", cost_micros: 3_000 },
      ])
    } finally {
      ctx.cleanup()
    }
  })
})
