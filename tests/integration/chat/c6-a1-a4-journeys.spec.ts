import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import type { AppContainer } from "../../../core/compose"
import { parsePngTextChunks } from "../../../core/domain/export/png-text"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { requirePoppler } from "../../helpers/require-poppler"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import {
  C6_DECOY_MARKER,
  C6_MISSING_GEOM_TEXT,
  C6_REPEATED_PHRASE,
  seedC6SyntheticCorpus,
  type C6SeededCorpus,
} from "./c6-synthetic-corpus"
import { buildSyntheticMultiPagePdf } from "./c6-synthetic-pdf"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const REMOTE_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}

async function runRealWorkerUntilIdle(container: AppContainer, workerId = "c6-a1-a4-worker"): Promise<void> {
  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  const loop = createWorkerJobLoop({
    workerId,
    queue: container.sqliteJobs ?? container.jobs,
    registry,
    services: container.services,
    concurrency: 1,
    leaseMs: container.config.CS_JOB_LEASE_MS,
  })
  let active = true
  while (active) {
    active = await loop.tickOnce()
  }
}

interface TurnDetailView {
  readonly id: string
  readonly seq: number
  readonly state: string
  readonly exhibits: readonly {
    readonly itemId: string
    readonly itemVersionId: string
    readonly documentVersionId: string
    readonly kind: "chart" | "table"
    readonly pageNo: number
    readonly cropUrl: string
    readonly copyPngUrl: string
    readonly citationUrl: string
    readonly sourceUrl: string
    readonly pageUrl: string
    readonly pdfUrl: string
    readonly citationText: string
  }[]
  readonly answer: {
    readonly state: string
    readonly sentences: readonly {
      readonly id: string
      readonly text: string | null
      readonly spanRefs?: readonly {
        readonly spanId: string
        readonly pageNo: number
        readonly quote: string
        readonly highlight?: {
          readonly status: "mapped" | "quote_only"
          readonly boxes: readonly { readonly x: number; readonly y: number; readonly w: number; readonly h: number }[]
        }
      }[]
    }[]
    readonly coverage?: { readonly missing: readonly string[]; readonly found: readonly string[] }
    readonly clarification?: { readonly reason: string; readonly prompt: string; readonly candidates: readonly string[] }
    readonly exhibitCoverage?: { readonly requestedTypes: readonly string[]; readonly foundTypes: readonly string[]; readonly missingTypes: readonly string[] }
  } | null
}

function getPromptContent(payload: unknown): string {
  if (typeof payload !== "object" || payload === null || !("messages" in payload)) return ""
  const messages = (payload as { readonly messages?: readonly { readonly content?: string }[] }).messages ?? []
  return messages.map((m) => m.content ?? "").join("\n")
}

function makeA2Transport(state: { mode: "prose" | "followup" | "ambiguous"; writePayload: Record<string, unknown> }) {
  return createFakeGatewayTransport((req) => {
    if (req.task !== "answer.plan") return modelOutcome(state.writePayload)
    if (state.mode === "followup") {
      return modelOutcome({
        requested: [
          { entity: "Headline CPI", period: "2023" },
          { entity: "Headline CPI", period: "2024" },
        ],
        nextQuery: null,
      })
    }
    if (state.mode === "ambiguous") {
      return modelOutcome({
        requested: [],
        nextQuery: null,
        clarification: {
          reason: "ambiguous_series",
          prompt: "UNTRUSTED <script>alert(1)</script>",
          candidates: ["Core CPI", "Regional Core CPI Table", "Invented Fake Series"],
        },
      })
    }
    return modelOutcome({ requested: [], nextQuery: null })
  })
}

function buildA4DecoyDraft(corpus: C6SeededCorpus) {
  return {
    sentences: [
      {
        kind: "numeric",
        sentenceId: "decoy_leak",
        entity: "Decoy CPI",
        metric: "Decoy CPI",
        period: "2024",
        unit: { kind: "percent", scale: "one" },
        value: 99.4,
        hedged: false,
        ref: { documentVersionId: corpus.decoy.dvId, itemVersionId: corpus.decoy.tableItvId, cellId: `${corpus.decoy.tableItvId}.r1c1` },
      },
    ],
    exhibits: [{ itemVersionId: corpus.decoy.tableItvId, documentVersionId: corpus.decoy.dvId, kind: "table" }],
  }
}

function buildA4MixedDraft(corpus: C6SeededCorpus) {
  return {
    sentences: [
      {
        kind: "numeric",
        sentenceId: "valid_2023",
        entity: "Headline CPI",
        metric: "Headline CPI",
        period: "2023",
        unit: { kind: "percent", scale: "one" },
        value: 4.1,
        hedged: false,
        ref: { documentVersionId: corpus.docA.dvId, itemVersionId: corpus.docA.tableItvId, cellId: `${corpus.docA.tableItvId}.r1c1` },
      },
      {
        kind: "numeric",
        sentenceId: "fabricated_value",
        entity: "Headline CPI",
        metric: "Headline CPI",
        period: "2023",
        unit: { kind: "percent", scale: "one" },
        value: 88.8,
        hedged: false,
        ref: { documentVersionId: corpus.docA.dvId, itemVersionId: corpus.docA.tableItvId, cellId: `${corpus.docA.tableItvId}.r1c1` },
      },
      {
        kind: "quote",
        sentenceId: "invented_span",
        quote: "Fabricated quote not in document",
        spanRef: {
          spanId: "pspn_00000000000000000000000000",
          documentVersionId: corpus.docA.dvId,
          pageNo: 1,
          textSha256: "f".repeat(64),
          normStart: 0,
          normEnd: 32,
        },
      },
    ],
    exhibits: [{ itemVersionId: "itv_01ARZ3NDEKTSV4RRFFQ69G5ZZZ", documentVersionId: corpus.docA.dvId, kind: "chart" }],
  }
}

function makeA4Transport(state: { scenario: "decoy" | "mixed_hostile"; corpus: C6SeededCorpus | null }) {
  return createFakeGatewayTransport((req) => {
    if (req.task === "answer.plan") {
      const requested =
        state.scenario === "mixed_hostile"
          ? [{ entity: "Headline CPI", period: "2023" }, { entity: "Unemployment Rate", period: "2023" }]
          : [{ entity: "Decoy CPI", period: "2024" }]
      return modelOutcome({ requested, nextQuery: null })
    }
    if (!state.corpus) return modelOutcome({ sentences: [] })
    return modelOutcome(state.scenario === "decoy" ? buildA4DecoyDraft(state.corpus) : buildA4MixedDraft(state.corpus))
  })
}

describe("C6 A1-A4 integrated offline journeys (real worker, Poppler, DB, retrieval, local fake gateway)", () => {
  it("A1: fresh start disables Chat with setup guidance; upload preflight, keyword Search, filters, and history trigger zero gateway requests", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const transport = createFakeGatewayTransport(() => Promise.reject(new Error("Gateway must not be called")))
    const h = await createChatHarness(ctx, {
      config: { OPENROUTER_API_KEY: "test-placeholder-token-1234" },
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const corpus = await seedC6SyntheticCorpus(h)

    const capRes = await h.callApi("GET", "/v1/chat/capabilities")
    expect(capRes.status).toBe(200)
    const cap = (await capRes.json()) as { readonly ready: boolean; readonly state: string; readonly reason: string }
    expect(cap.ready).toBe(false)
    expect(cap.state).toBe("unavailable")
    expect(cap.reason.length).toBeGreaterThan(10)

    const pdfBytes = buildSyntheticMultiPagePdf([{ lines: [{ y: 700, text: "Offline preflight inflation check" }] }])
    const sha256 = createHash("sha256").update(pdfBytes).digest("hex")
    const createUp = await h.callApi("POST", "/v1/uploads", {
      body: { filename: "offline-preflight.pdf", bytes: pdfBytes.byteLength, sha256, contentType: "application/pdf" },
    })
    expect(createUp.status).toBe(201)
    const created = (await createUp.json()) as { readonly id: string }

    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, container: h.container, port: "3000", getLocalToken: () => TEST_TOKEN })
    const putRes = await dispatch(
      new Request(`http://127.0.0.1:3000/v1/uploads/${created.id}/content`, {
        method: "PUT",
        headers: authHeaders({ "content-type": "application/pdf" }),
        body: pdfBytes,
      }),
    )
    expect(putRes.status).toBe(200)
    const completeRes = await h.callApi("POST", `/v1/uploads/${created.id}/complete`, { body: { autoStart: false } })
    expect(completeRes.status).toBe(202)
    const completed = (await completeRes.json()) as { readonly jobId: string }
    await runRealWorkerUntilIdle(h.container, "c6-a1-preflight")

    const preflightJobRes = await h.callApi("GET", `/v1/jobs/${completed.jobId}`)
    expect(preflightJobRes.status).toBe(200)
    expect(await preflightJobRes.json()).toMatchObject({ type: "ingest.preflight", state: "succeeded" })

    const uploadAfterRes = await h.callApi("GET", `/v1/uploads/${created.id}`)
    expect(uploadAfterRes.status).toBe(200)
    const uploadAfter = (await uploadAfterRes.json()) as {
      readonly state: string
      readonly documentId: string | null
      readonly documentVersionId: string | null
    }
    expect(uploadAfter.state).toBe("needs_approval")
    expect(uploadAfter.documentId).toBeTruthy()
    expect(uploadAfter.documentVersionId).toBeTruthy()

    const jobsRes = await h.callApi("GET", "/v1/jobs")
    expect(jobsRes.status).toBe(200)
    const jobsBody = (await jobsRes.json()) as { readonly data: readonly { readonly type: string }[] }
    expect(jobsBody.data.map((j) => j.type)).toEqual(["ingest.preflight"])

    const searchRes = await h.callApi("GET", "/v1/search?q=inflation&mode=keyword")
    expect(searchRes.status).toBe(200)
    const searchBody = (await searchRes.json()) as { readonly data: readonly { readonly documentVersionId: string }[] }
    expect(searchBody.data.some((hit) => hit.documentVersionId === corpus.docA.dvId)).toBe(true)

    expect((await h.callApi("GET", "/v1/items?kind=table&limit=20")).status).toBe(200)
    expect((await h.callApi("GET", "/v1/conversations")).status).toBe(200)
    expect(transport.requests).toHaveLength(0)
  })

  it("A2: real worker verifies verbatim text-only prose, repeated-phrase Poppler highlight, quote-only fallback, 2023 follow-up with period guard, and controlled clarification", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const state: { mode: "prose" | "followup" | "ambiguous"; writePayload: Record<string, unknown> } = {
      mode: "prose",
      writePayload: { sentences: [] },
    }
    const transport = makeA2Transport(state)
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const corpus = await seedC6SyntheticCorpus(h)
    const p1 = corpus.docA.page1Span
    const secondIdx = p1.text.indexOf(C6_REPEATED_PHRASE, p1.text.indexOf(C6_REPEATED_PHRASE) + 1)
    const p3 = corpus.docA.page3Span

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: {
        title: "Inflation A2",
        sources: [
          { documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId },
          { documentId: corpus.docB.docId, documentVersionId: corpus.docB.dvId },
        ],
      },
    })).json()) as { readonly id: string }

    state.mode = "prose"
    state.writePayload = {
      sentences: [
        {
          kind: "quote",
          sentenceId: "q_second_occ",
          quote: C6_REPEATED_PHRASE,
          spanRef: {
            spanId: p1.spanId,
            documentVersionId: corpus.docA.dvId,
            pageNo: 1,
            textSha256: corpus.docA.textA1Sha,
            normStart: p1.normStart + secondIdx,
            normEnd: p1.normStart + secondIdx + C6_REPEATED_PHRASE.length,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_missing_geom",
          quote: C6_MISSING_GEOM_TEXT,
          spanRef: {
            spanId: p3.spanId,
            documentVersionId: corpus.docA.dvId,
            pageNo: 3,
            textSha256: corpus.docA.textA3Sha,
            normStart: p3.normStart,
            normEnd: p3.normEnd,
          },
        },
      ],
    }

    expect(
      (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
        body: { question: "What explanation does the report give for core inflation and supply chain bottlenecks?" },
      })).status,
    ).toBe(202)
    await runRealWorkerUntilIdle(h.container, "c6-a2-t1")

    const afterT1 = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly TurnDetailView[] }
    const sRepeat = afterT1.turns[0]?.answer?.sentences.find((s) => s.id === "q_second_occ")
    const sMissing = afterT1.turns[0]?.answer?.sentences.find((s) => s.id === "q_missing_geom")
    expect(sRepeat?.spanRefs?.[0]?.quote).toBe(p1.text.slice(secondIdx, secondIdx + C6_REPEATED_PHRASE.length))
    expect(sRepeat?.spanRefs?.[0]?.highlight?.status).toBe("mapped")
    expect(sRepeat?.spanRefs?.[0]?.highlight?.boxes[0]?.y).toBeGreaterThan(0.5)
    expect(sMissing?.spanRefs?.[0]?.quote).toBe(C6_MISSING_GEOM_TEXT)
    expect(sMissing?.spanRefs?.[0]?.highlight?.status).toBe("quote_only")
    expect(sMissing?.spanRefs?.[0]?.highlight?.boxes).toEqual([])

    state.mode = "followup"
    state.writePayload = {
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
          ref: { documentVersionId: corpus.docA.dvId, itemVersionId: corpus.docA.tableItvId, cellId: `${corpus.docA.tableItvId}.r1c1` },
        },
        {
          kind: "numeric",
          sentenceId: "n_drifted_2024",
          entity: "Headline CPI",
          metric: "Headline CPI",
          period: "2024",
          unit: { kind: "percent", scale: "one" },
          value: 2.9,
          hedged: false,
          ref: { documentVersionId: corpus.docA.dvId, itemVersionId: corpus.docA.tableItvId, cellId: `${corpus.docA.tableItvId}.r1c2` },
        },
      ],
    }

    const reqCountBeforeT2 = transport.requests.length
    expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "And in 2023?" } })).status).toBe(202)
    await runRealWorkerUntilIdle(h.container, "c6-a2-t2")

    const t2PlanPrompt = getPromptContent(transport.requests[reqCountBeforeT2]?.payload)
    expect(t2PlanPrompt).toContain('<doc id="conversation_context">')
    expect(t2PlanPrompt).toContain("priorContextNotEvidence")
    const afterT2 = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly TurnDetailView[] }
    const t2Sentences = afterT2.turns[1]?.answer?.sentences ?? []
    expect(t2Sentences.some((s) => s.id === "n_2023" && (s.text ?? "").includes("4.1%"))).toBe(true)
    expect(t2Sentences.some((s) => s.id === "n_drifted_2024")).toBe(false)

    state.mode = "ambiguous"
    const reqCountBeforeT3 = transport.requests.length
    expect(
      (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "Compare Core CPI across reports" } })).status,
    ).toBe(202)
    await runRealWorkerUntilIdle(h.container, "c6-a2-t3")

    expect(transport.requests.slice(reqCountBeforeT3).map((r) => r.task)).toEqual(["answer.plan"])
    const afterT3 = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly TurnDetailView[] }
    const clar = afterT3.turns[2]?.answer?.clarification
    expect(clar?.reason).toBe("ambiguous_series")
    expect(clar?.prompt).not.toContain("<script>")
    expect(clar?.candidates).not.toContain("Invented Fake Series")
  })

  it("A3: returns original chart and table inline without numeric claims, preserves exact crop bytes, export citation, and edition/page links", async (ctx) => {
    let draftExhibits: readonly { readonly itemVersionId: string; readonly documentVersionId: string; readonly kind: "chart" | "table" }[] = []
    const transport = createFakeGatewayTransport((req) =>
      req.task === "answer.plan"
        ? modelOutcome({ requested: [], nextQuery: null })
        : modelOutcome({ sentences: [], exhibits: draftExhibits, requestedExhibitTypes: ["chart", "table"] }),
    )
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const corpus = await seedC6SyntheticCorpus(h)
    draftExhibits = [
      { itemVersionId: corpus.docA.chartItvId, documentVersionId: corpus.docA.dvId, kind: "chart" },
      { itemVersionId: corpus.docA.tableItvId, documentVersionId: corpus.docA.dvId, kind: "table" },
    ]

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: {
        sources: [
          { documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId },
          { documentId: corpus.docB.docId, documentVersionId: corpus.docB.dvId },
        ],
      },
    })).json()) as { readonly id: string }

    expect(
      (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
        body: { question: "Show me the chart and the table behind inflation" },
      })).status,
    ).toBe(202)
    await runRealWorkerUntilIdle(h.container, "c6-a3")

    const detail = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly TurnDetailView[] }
    const turn = detail.turns[0]
    expect(turn?.state).toBe("completed")
    expect(turn?.answer?.sentences).toEqual([])
    expect(turn?.exhibits.map((e) => e.kind)).toEqual(["chart", "table"])
    expect(turn?.answer?.exhibitCoverage?.foundTypes).toEqual(["chart", "table"])

    const chartCard = turn.exhibits[0]
    const tableCard = turn.exhibits[1]
    const chartCropRes = await h.callApi("GET", chartCard.cropUrl)
    expect(chartCropRes.status).toBe(200)
    expect(chartCropRes.headers.get("cache-control")).toBe("private, no-store")
    expect(Buffer.from(await chartCropRes.arrayBuffer())).toEqual(Buffer.from(corpus.docA.chartCropBytes))

    const tableCropRes = await h.callApi("GET", tableCard.cropUrl)
    expect(tableCropRes.status).toBe(200)
    expect(Buffer.from(await tableCropRes.arrayBuffer())).toEqual(Buffer.from(corpus.docA.tableCropBytes))

    const exportRes = await h.callApi("GET", chartCard.copyPngUrl)
    expect(exportRes.status).toBe(200)
    expect(JSON.stringify(parsePngTextChunks(new Uint8Array(await exportRes.arrayBuffer())))).toContain("Macro Inflation Review 2024")

    const citRes = await h.callApi("GET", chartCard.citationUrl)
    expect(citRes.status).toBe(200)
    expect(await citRes.text()).toContain("Macro Inflation Review 2024")

    const srcRes = await h.callApi("GET", chartCard.sourceUrl)
    expect(srcRes.status).toBe(200)
    const srcJson = (await srcRes.json()) as { readonly documentVersionId: string; readonly pageNo: number }
    expect(srcJson.documentVersionId).toBe(corpus.docA.dvId)
    expect(srcJson.pageNo).toBe(2)

    const pageRes = await h.callApi("GET", `/v1/documents/${corpus.docA.docId}/versions/${corpus.docA.dvId}/pages/1`)
    expect(pageRes.status).toBe(200)
    expect(pageRes.headers.get("cache-control")).toBe("private, no-store")
  })

  it("A4: blocks decoy-only facts, names mixed coverage gaps, and strips malformed, invented, or unsupported claims from API and history", async (ctx) => {
    const state: { scenario: "decoy" | "mixed_hostile"; corpus: C6SeededCorpus | null } = { scenario: "decoy", corpus: null }
    const transport = makeA4Transport(state)
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: REMOTE_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const corpus = await seedC6SyntheticCorpus(h)
    state.corpus = corpus

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: {
        sources: [
          { documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId },
          { documentId: corpus.docB.docId, documentVersionId: corpus.docB.dvId },
        ],
      },
    })).json()) as { readonly id: string }

    state.scenario = "decoy"
    expect(
      (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
        body: { question: "What was the hyperinflation shock in 2024?" },
      })).status,
    ).toBe(202)
    await runRealWorkerUntilIdle(h.container, "c6-a4-decoy")

    const allPrompts = transport.requests.map((r) => getPromptContent(r.payload)).join("\n")
    expect(allPrompts).not.toContain(corpus.decoy.dvId)
    expect(allPrompts).not.toContain(corpus.decoy.tableItvId)
    expect(allPrompts).not.toContain(C6_DECOY_MARKER)

    const afterDecoy = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly TurnDetailView[] }
    expect(afterDecoy.turns[0]?.answer?.state).toBe("abstained")
    expect(afterDecoy.turns[0]?.answer?.sentences).toEqual([])
    expect(afterDecoy.turns[0]?.exhibits).toEqual([])

    state.scenario = "mixed_hostile"
    expect(
      (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
        body: { question: "Give 2023 Headline CPI and 2023 Unemployment Rate" },
      })).status,
    ).toBe(202)
    await runRealWorkerUntilIdle(h.container, "c6-a4-mixed")

    const afterMixed = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as { readonly turns: readonly TurnDetailView[] }
    const mixedTurn = afterMixed.turns[1]
    const texts = (mixedTurn?.answer?.sentences ?? []).map((s) => s.text ?? "").join(" ")
    expect(texts).toContain("4.1%")
    expect(texts).not.toContain("88.8%")
    expect(texts).not.toContain("Fabricated quote")
    expect(mixedTurn?.exhibits).toEqual([])
    expect(mixedTurn?.answer?.coverage?.missing.some((m) => m.includes("Unemployment"))).toBe(true)
  })
})
