import { cpSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { compose, type AppContainer } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { C6_REPEATED_PHRASE, seedC6SyntheticCorpus } from "./c6-synthetic-corpus"
import { addSyntheticChatProofsToTempConfig, createChatHarness, makeRemoteAnswerRules } from "./helpers"

const REMOTE_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}

interface TestLatch {
  readonly entered: () => void
  readonly enteredPromise: Promise<void>
  readonly release: () => void
  readonly releasePromise: Promise<void>
}

function createLatch(): TestLatch {
  let entered!: () => void
  let release!: () => void
  const enteredPromise = new Promise<void>((r) => { entered = r })
  const releasePromise = new Promise<void>((r) => { release = r })
  return { entered, enteredPromise, release, releasePromise }
}

function startTestWorker(container: AppContainer, workerId: string, leaseMs = 10_000) {
  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  const loop = createWorkerJobLoop({
    workerId,
    queue: container.sqliteJobs ?? container.jobs,
    registry,
    services: container.services,
    concurrency: 1,
    leaseMs,
    pollIntervalMs: 20,
    heartbeatIntervalMs: 600_000,
    reapIntervalMs: 600_000,
  })
  loop.start()
  return loop
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise<void>((r) => { setTimeout(r, 25) })
  }
  throw new Error("Timed out waiting for condition")
}

function createContainerCaller(container: AppContainer) {
  const dispatch = createV1Dispatcher({ routes: V1_ROUTES, container, port: "3000", getLocalToken: () => TEST_TOKEN })
  const call = (method: string, p: string, opts: { readonly body?: unknown; readonly headers?: Record<string, string> } = {}) =>
    dispatch(
      new Request(`http://127.0.0.1:3000${p}`, {
        method,
        headers: authHeaders({
          ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
          ...(method === "POST" ? { "idempotency-key": crypto.randomUUID() } : {}),
          ...opts.headers,
        }),
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      }),
    )
  return { dispatch, call }
}

function makeA5Transport(state: {
  shouldLatchWrite: boolean
  draftItv: string
  draftDv: string
  readonly latch: TestLatch
}) {
  return createFakeGatewayTransport(async (req) => {
    if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
    if (state.shouldLatchWrite) {
      state.latch.entered()
      await state.latch.releasePromise
    }
    return modelOutcome({
      sentences: [],
      exhibits: [{ itemVersionId: state.draftItv, documentVersionId: state.draftDv, kind: "chart" }],
      requestedExhibitTypes: ["chart"],
    })
  })
}

function makeA6Transport(state: {
  readonly getMode: () => "kill" | "retry" | "sse"
  readonly getRefs: () => { readonly tableItv: string; readonly dv: string }
  readonly onWrite: () => void
  readonly killLatch: TestLatch
  readonly sseLatch: TestLatch
}) {
  return createFakeGatewayTransport(async (req) => {
    if (req.task === "answer.plan") {
      if (state.getMode() === "kill") {
        state.killLatch.entered()
        await state.killLatch.releasePromise
      }
      if (state.getMode() === "sse") {
        state.sseLatch.entered()
        await state.sseLatch.releasePromise
      }
      return modelOutcome({ requested: [{ entity: "Headline CPI", period: "2023" }], nextQuery: null })
    }
    state.onWrite()
    const refs = state.getRefs()
    return modelOutcome({
      sentences: [
        {
          kind: "numeric",
          sentenceId: "n_2023",
          entity: "Headline CPI",
          metric: "Headline CPI",
          period: "2023",
          unit: { kind: "percent", scale: "one" },
          value: 4.1,
          hedged: false,
          ref: { documentVersionId: refs.dv, itemVersionId: refs.tableItv, cellId: `${refs.tableItv}.r1c1` },
        },
      ],
    })
  })
}

function extractMessageText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null || !("messages" in payload)) return ""
  const msgs = (payload as { readonly messages?: readonly { readonly content?: string }[] }).messages ?? []
  return msgs.map((m) => m.content ?? "").join("\n")
}

function assertPayloadPrivacyAllowlist(payload: unknown, secretKey: string): string {
  const messageText = extractMessageText(payload)
  const serialized = JSON.stringify(payload)
  expect(messageText.length).toBeGreaterThan(20)
  expect(messageText).not.toContain(secretKey)
  expect(serialized).not.toContain(secretKey)
  expect(serialized).not.toContain("%PDF-")
  expect(serialized).not.toContain("data:image/")
  expect(serialized).not.toContain("iVBORw0KGgo")
  expect(serialized).not.toContain("<html>")
  expect(payload).not.toHaveProperty("tools")
  return messageText
}

async function waitTurnSettled(call: ReturnType<typeof createContainerCaller>["call"], convId: string): Promise<void> {
  await waitUntil(async () => {
    const d = (await (await call("GET", `/v1/conversations/${convId}`)).json()) as { readonly activeTurnId: string | null }
    return d.activeTurnId === null
  })
}

describe("C6 A5-A7 cross-scope lifecycle, worker recovery, restart, budget & payload privacy", () => {
  it("A5: enforces cross-scope isolation, immediate uncached denial on trash, mid-turn replacement fencing, restore, and clean purge", async (ctx) => {
    const state = { shouldLatchWrite: false, draftItv: "", draftDv: "", latch: createLatch() }
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: makeA5Transport(state) },
    })
    const corpus = await seedC6SyntheticCorpus(h)
    state.draftItv = corpus.docA.chartItvId
    state.draftDv = corpus.docA.dvId

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId }] },
    })).json()) as { readonly id: string }

    const foreignDispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      container: h.container,
      port: "3000",
      getLocalToken: () => TEST_TOKEN,
      getLocalPrincipal: () =>
        Promise.resolve({
          kind: "user" as const,
          userId: h.container.idGen.next("usr"),
          workspaceId: h.principal.workspaceId,
          role: "owner" as const,
          via: "local" as const,
        }),
    })
    expect((await foreignDispatch(new Request(`http://127.0.0.1:3000/v1/conversations/${conv.id}`, { method: "GET", headers: authHeaders() }))).status).toBe(404)

    state.shouldLatchWrite = true
    expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Show me the inflation chart" } })).status).toBe(202)
    const worker = startTestWorker(h.container, "c6-a5-midturn")
    try {
      await state.latch.enteredPromise
      await h.writer.write((db) => {
        db.prepare("update document_version set extractor_fingerprint = 're-extracted-v2' where workspace_id = ? and id = ?").run(
          h.principal.workspaceId,
          corpus.docA.dvId,
        )
      })
      state.latch.release()
      await waitUntil(async () => {
        const d = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly scopeStatus: string; readonly activeTurnId: string | null }
        return d.activeTurnId === null && d.scopeStatus === "stale"
      })
    } finally {
      await worker.stop(2_000)
    }

    const staleDetail = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as {
      readonly scopeStatus: string
      readonly turns: readonly { readonly exhibits: readonly unknown[]; readonly answer: { readonly sentences: readonly unknown[] } | null }[]
    }
    expect(staleDetail.scopeStatus).toBe("stale")
    expect(staleDetail.turns[0]?.exhibits).toEqual([])
    expect(staleDetail.turns[0]?.answer?.sentences ?? []).toEqual([])

    expect((await h.callApi("DELETE", `/v1/documents/${corpus.docA.docId}`)).status).toBe(202)
    expect((await h.callApi("GET", `/v1/documents/${corpus.docA.docId}/versions/${corpus.docA.dvId}/pages/1`)).status).toBe(404)
    expect((await h.callApi("GET", `/v1/items/${corpus.docA.chartItemId}/crop?version=${corpus.docA.chartItvId}`)).status).toBe(404)

    expect((await h.callApi("POST", `/v1/documents/${corpus.docA.docId}:restore`, { body: {} })).status).toBe(200)
    const restoredPage = await h.callApi("GET", `/v1/documents/${corpus.docA.docId}/versions/${corpus.docA.dvId}/pages/1`)
    expect(restoredPage.status).toBe(200)
    expect(restoredPage.headers.get("cache-control")).toBe("private, no-store")

    expect((await h.callApi("DELETE", `/v1/conversations/${conv.id}`)).status).toBe(200)
    expect((await h.callApi("GET", `/v1/conversations/${conv.id}`)).status).toBe(404)
  })

  it("A6: recovers from worker death mid-turn, >10s SSE disconnect, double-send, two tabs, stop, retry, and full restart with zero duplicate paid work", async (ctx) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-a6-"))
    ctx.onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    const dataRoot = path.join(root, "data")
    const cfgDir = path.join(root, "config")
    let nowMs = Date.parse("2027-01-01T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }

    await prepareDataRoot(dataRoot, { clock, migrationsDir: path.join(process.cwd(), "migrations") })
    cpSync(path.join(process.cwd(), "config"), cfgDir, { recursive: true })
    addSyntheticChatProofsToTempConfig(cfgDir, path.join(root, "eval", "runs"))
    const { config } = loadConfig({ CS_DATA_ROOT: dataRoot, CS_CONFIG_DIR: cfgDir, ...REMOTE_CONFIG, CS_JOB_LEASE_MS: "5000" })

    let mode: "kill" | "retry" | "sse" = "kill"
    let corpusTableItv = ""
    let corpusDv = ""
    let writeAttempts = 0
    const killLatch = createLatch()
    const sseLatch = createLatch()
    const transportOpts = {
      getMode: () => mode,
      getRefs: () => ({ tableItv: corpusTableItv, dv: corpusDv }),
      onWrite: () => { writeAttempts += 1 },
      killLatch,
      sseLatch,
    }
    const c1 = compose(config, { clock, gatewayTransport: makeA6Transport(transportOpts), role: "worker" })
    const principal = await c1.localPrincipal.getLocalPrincipal()
    const corpus = await seedC6SyntheticCorpus({ container: c1, principal, writer: (c1.catalog as SqliteCatalogStore).writer })
    corpusTableItv = corpus.docA.tableItvId
    corpusDv = corpus.docA.dvId

    const { dispatch: dispatch1, call: call1 } = createContainerCaller(c1)
    const conv = (await (await call1("POST", "/v1/conversations", {
      body: { sources: [{ documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId }] },
    })).json()) as { readonly id: string }

    const dupKey = "idem-c6-double-send-0001"
    const send1 = await call1("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "What was 2023 Headline CPI?" }, headers: { "idempotency-key": dupKey } })
    expect(send1.status).toBe(202)
    const firstTurn = (await send1.json()) as { readonly id: string; readonly askId: string }

    const doubleSend = await call1("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "What was 2023 Headline CPI?" }, headers: { "idempotency-key": dupKey } })
    expect(doubleSend.status).toBe(202)
    expect(((await doubleSend.json()) as { readonly id: string }).id).toBe(firstTurn.id)
    expect((await call1("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Second tab concurrent send" } })).status).toBe(409)

    mode = "kill"
    const killedWorker = startTestWorker(c1, "c6-killed-worker", 5_000)
    await killLatch.enteredPromise
    nowMs += 15_000
    await (c1.sqliteJobs ?? c1.jobs).reapExpired()
    await c1.services.conversations?.repairStranded()
    killLatch.release()
    await killedWorker.stop(2_000)

    const afterKill = (await (await call1("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly activeTurnId: string | null; readonly turns: readonly { readonly state: string; readonly answer: unknown }[] }
    expect(afterKill.activeTurnId).toBeNull()
    expect(afterKill.turns[0]?.state).toBe("failed")
    expect(afterKill.turns[0]?.answer).toBeNull()

    mode = "retry"
    expect((await call1("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "What was 2023 Headline CPI?", retryOfTurnId: firstTurn.id } })).status).toBe(202)
    const worker2 = startTestWorker(c1, "c6-worker-2", 60_000)
    try {
      await waitTurnSettled(call1, conv.id)
      mode = "sse"
      const t3Res = await call1("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Confirm 2023 Headline CPI" } })
      expect(t3Res.status).toBe(202)
      const t3 = (await t3Res.json()) as { readonly askId: string }

      await sseLatch.enteredPromise
      const sseAbort = new AbortController()
      const sseRes = await dispatch1(new Request(`http://127.0.0.1:3000/v1/asks/${t3.askId}/events`, { method: "GET", headers: authHeaders({ accept: "text/event-stream" }), signal: sseAbort.signal }))
      expect(sseRes.status).toBe(200)
      sseAbort.abort()
      await sseRes.body?.cancel()

      nowMs += 15_000
      sseLatch.release()
      await waitTurnSettled(call1, conv.id)
    } finally {
      await worker2.stop(2_000)
    }

    expect((await call1("POST", `/v1/conversations/${conv.id}/stop`)).status).toBe(200)
    expect(writeAttempts).toBe(2)
    await c1.close()

    const c2 = compose(config, { clock, gatewayTransport: makeA6Transport(transportOpts), role: "worker" })
    ctx.onTestFinished(() => c2.close())
    await c2.services.conversations?.repairStranded()
    const { call: call2 } = createContainerCaller(c2)
    const afterRestart = (await (await call2("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly { readonly state: string; readonly retryOfTurnId: string | null }[] }
    expect(afterRestart.turns.map((t) => t.state)).toEqual(["failed", "completed", "completed"])
    expect(afterRestart.turns[1]?.retryOfTurnId).toBe(firstTurn.id)
    const heldHolds = (c2.catalog as SqliteCatalogStore).writer.readOnly((db) =>
      db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(principal.workspaceId),
    )
    expect(heldHolds).toHaveLength(0)
  })

  it("A7: audits fake-gateway payloads against strict allowlist and blocks racing budgets, tiny budgets, local-only policy, and destination refusal with zero egress", async (ctx) => {
    const capturedPayloads: { readonly task: string; readonly payload: unknown }[] = []
    let quoteSpanRef: { readonly spanId: string; readonly dvId: string; readonly sha: string; readonly start: number; readonly end: number } | null = null
    const transport = createFakeGatewayTransport((req) => {
      capturedPayloads.push({ task: req.task, payload: req.payload })
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      if (!quoteSpanRef) return modelOutcome({ sentences: [] })
      return modelOutcome({
        sentences: [
          {
            kind: "quote",
            sentenceId: "q_a7",
            quote: C6_REPEATED_PHRASE,
            spanRef: {
              spanId: quoteSpanRef.spanId,
              documentVersionId: quoteSpanRef.dvId,
              pageNo: 1,
              textSha256: quoteSpanRef.sha,
              normStart: quoteSpanRef.start,
              normEnd: quoteSpanRef.end,
            },
          },
        ],
      })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const corpus = await seedC6SyntheticCorpus(h)
    const p1 = corpus.docA.page1Span
    const firstIdx = p1.text.indexOf(C6_REPEATED_PHRASE)
    quoteSpanRef = {
      spanId: p1.spanId,
      dvId: corpus.docA.dvId,
      sha: corpus.docA.textA1Sha,
      start: p1.normStart + firstIdx,
      end: p1.normStart + firstIdx + C6_REPEATED_PHRASE.length,
    }

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId }] },
    })).json()) as { readonly id: string }

    expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Blocked", expectedDestinationFingerprint: "wrong-fingerprint" } })).status).toBe(409)
    expect(capturedPayloads).toHaveLength(0)

    expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "What drove core inflation?" } })).status).toBe(202)
    const worker = startTestWorker(h.container, "c6-a7-worker")
    try {
      await waitTurnSettled(h.callApi, conv.id)
      expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "And what happened in 2024?" } })).status).toBe(202)
      await waitTurnSettled(h.callApi, conv.id)
    } finally {
      await worker.stop(2_000)
    }

    expect(capturedPayloads.length).toBeGreaterThanOrEqual(4)
    const auditedTexts = capturedPayloads.map((c) => assertPayloadPrivacyAllowlist(c.payload, REMOTE_CONFIG.OPENROUTER_API_KEY))
    expect(auditedTexts[0]).toContain("What drove core inflation?")
    expect(auditedTexts[0]).toContain("<doc id=")
    const ctxText = auditedTexts.find((text) => text.includes('<doc id="conversation_context">'))
    expect(ctxText).toBeDefined()
    const ctxMatch = /<doc id="conversation_context">([\s\S]*?)<\/doc>/.exec(ctxText ?? "")
    expect(ctxMatch).not.toBeNull()
    const ctxBytes = Buffer.byteLength(ctxMatch?.[0] ?? "", "utf8")
    expect(ctxBytes).toBeGreaterThan(0)
    expect(ctxBytes).toBeLessThanOrEqual(2048)

    const lowBudget = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: { ...REMOTE_CONFIG, CS_CHAT_MAX_USD_PER_TURN: "0.000001", CS_CHAT_MAX_USD_PER_THREAD: "0.000001" },
    })
    expect(((await (await lowBudget.callApi("GET", "/v1/chat/capabilities")).json()) as { readonly ready: boolean }).ready).toBe(false)

    const localOnly = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: { ...REMOTE_CONFIG, CS_PRIVACY_LEVEL: "local_only" },
    })
    const localCap = (await (await localOnly.callApi("GET", "/v1/chat/capabilities")).json()) as { readonly ready: boolean; readonly state: string }
    expect(localCap.ready).toBe(false)
    expect(localCap.state).toBe("blocked_privacy")

    const tightMeter = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: REMOTE_CONFIG,
    })
    await tightMeter.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id,scope,scope_id,period,limit_micros,mode) values (?,'workspace',?,'day',10000,'block')",
      ).run(tightMeter.principal.workspaceId, tightMeter.principal.workspaceId)
    })
    const results = await Promise.all(
      Array.from({ length: 6 }, () => tightMeter.container.usageMeter.reserve(tightMeter.principal, null, "answer.plan", 6_000)),
    )
    const admitted = results.filter((r): r is Extract<typeof r, { readonly ok: true }> => r.ok)
    expect(admitted).toHaveLength(1)
    for (const r of admitted) await tightMeter.container.usageMeter.release(r.reservation)
  })
})
