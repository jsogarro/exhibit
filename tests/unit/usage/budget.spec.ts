import { describe, expect, it } from "vitest"

import { createNodeIdGen } from "../../../core/adapters/idgen"
import { resolveCallCost, usdToMicros } from "../../../core/application/usage/ledger"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import type { LocalUserPrincipal, Principal } from "../../../core/application/local/principal"
import type { UsageReservation } from "../../../core/application/ports/gateway"
import type { Id } from "../../../core/domain/ids"

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeLedgerCall(params: {
  readonly id: Id<"ldg">
  readonly jobId: Id<"job">
  readonly requestId: string
  readonly costMicros: number
  readonly nowIso: string
}) {
  return {
    id: params.id,
    workspaceId: PRINCIPAL.workspaceId,
    userId: PRINCIPAL.userId,
    apiKeyId: null,
    jobId: params.jobId,
    askId: null,
    requestId: params.requestId,
    task: "extract.page.detect" as const,
    source: "job" as const,
    ruleTableVersion: "a".repeat(64),
    ruleId: "r1",
    modelRequested: "google/gemini-2.5-flash-lite",
    modelActual: "google/gemini-2.5-flash-lite",
    providerActual: "Google",
    fallbackReason: null,
    inputTokens: 100,
    outputTokens: 50,
    images: 1,
    audioMs: null,
    latencyMs: 100,
    cacheHit: false,
    cacheKey: "c".repeat(64),
    promptSha: null,
    schemaSha: null,
    costMicros: params.costMicros,
    costSource: "provider" as const,
    status: "ok" as const,
    createdAt: params.nowIso,
  }
}

async function runBudgetTrial(trial: number, rng: () => number, clock: { now(): Date }): Promise<void> {
  const idGen = createNodeIdGen(clock)
  const store = createMemoryUsageStore()
  const meter = createUsageMeter({ store, clock, idGen })
  const jobId = idGen.next("job")
  const budgetMicros = 50_000 + Math.floor(rng() * 200_000)
  store.setJobBudget(PRINCIPAL.workspaceId, jobId, budgetMicros)

  const held: UsageReservation[] = []

  for (let step = 0; step < 40; step += 1) {
    const action = rng()
    if (action < 0.6 || held.length === 0) {
      const estimate = 5_000 + Math.floor(rng() * 40_000)
      const res = await meter.reserve(PRINCIPAL, jobId, "extract.page.detect", estimate)
      if (res.ok) held.push(res.reservation)
      else expect(res.reason).toBe("job_budget")
    } else if (action < 0.85) {
      const [picked] = held.splice(Math.floor(rng() * held.length), 1)
      const actual = Math.floor(rng() * (picked.micros + 1))
      await meter.settle(
        picked,
        makeLedgerCall({ id: idGen.next("ldg"), jobId, requestId: `req-${String(trial)}-${String(step)}`, costMicros: actual, nowIso: clock.now().toISOString() }),
      )
    } else {
      const [picked] = held.splice(Math.floor(rng() * held.length), 1)
      await meter.release(picked)
    }

    const snap = store.getJobBudgetState(PRINCIPAL.workspaceId, jobId)
    expect(snap.spentMicros + snap.heldMicros).toBeLessThanOrEqual(budgetMicros)
    expect(snap.spentMicros).toBeLessThanOrEqual(budgetMicros)
  }

  for (const rem of held) await meter.release(rem)
  const finalSnap = store.getJobBudgetState(PRINCIPAL.workspaceId, jobId)
  expect(finalSnap.heldMicros).toBe(0)
  expect(finalSnap.spentMicros).toBeLessThanOrEqual(budgetMicros)
  const ledgerSum = store.listLedger(PRINCIPAL.workspaceId).filter((r) => r.jobId === jobId).reduce((acc, r) => acc + r.costMicros, 0)
  expect(finalSnap.spentMicros).toBe(ledgerSum)
}

describe("job budget reservations", () => {
  it("AC-56: a job's spend never exceeds its budget (randomized property test)", async () => {
    const rng = makeRng(20261224)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    for (let trial = 0; trial < 50; trial += 1) {
      await runBudgetTrial(trial, rng, clock)
    }

    // Principal variants, reservation reaping, and estimated cost fallbacks (tokens, audio seconds, ceiling)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const advClock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(advClock)
    const store = createMemoryUsageStore()
    const meter = createUsageMeter({ store, clock: advClock, idGen, reservationTtlMs: 1_000 })

    const principals: readonly Principal[] = [
      PRINCIPAL,
      { kind: "apiKey", keyId: "key_01ARZ3NDEKTSV4RRFFQ69G5FAV", userId: PRINCIPAL.userId, workspaceId: PRINCIPAL.workspaceId, role: "owner", scopes: new Set(["read"]) },
      { kind: "system", job: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV", actAs: PRINCIPAL },
      { kind: "share", linkId: "shr_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: PRINCIPAL.workspaceId },
    ]
    for (const p of principals) {
      const r = await meter.reserve(p, null, "extract.page.detect", 1_000)
      expect(r.ok).toBe(true)
    }
    expect(store.listReservations(PRINCIPAL.workspaceId)).toHaveLength(4)
    nowMs += 2_000
    expect(await meter.reapExpired()).toBe(4)

    expect(usdToMicros(-1)).toBe(0)
    expect(usdToMicros(Number.NaN)).toBe(0)
    expect(
      resolveCallCost({
        providerCostUsd: null, inputTokens: null, outputTokens: null, audioMs: 2_000,
        price: { inputPerMTokUsd: 0, outputPerMTokUsd: 0, perSecondUsd: 0.0001 }, costCeilingUsd: 0.05,
      }),
    ).toEqual({ costMicros: 200, costSource: "estimated" })
    expect(
      resolveCallCost({
        providerCostUsd: null, inputTokens: 0, outputTokens: 0, audioMs: null,
        price: { inputPerMTokUsd: 0, outputPerMTokUsd: 0 }, costCeilingUsd: 0.02,
      }),
    ).toEqual({ costMicros: 20_000, costSource: "estimated" })
  })
})
