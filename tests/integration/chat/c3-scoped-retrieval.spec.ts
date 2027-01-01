import { performance } from "node:perf_hooks"

import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { retrieve } from "../../../core/application/ask/evidence"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { Id } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "0.50",
}

const NOW = "2027-01-01T12:00:00.000Z"

interface SeedDocInput {
  readonly wsId: Id<"ws">
  readonly srcId: Id<"src">
  readonly docId: Id<"doc">
  readonly dvId: Id<"dv">
  readonly title: string
  readonly locator: string
  readonly pdfSha: string
  readonly publishSeq: number
}

function seedPublishedDoc(db: SqlDbLike, input: SeedDocInput): void {
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)",
  ).run(input.wsId, input.pdfSha, input.pdfSha, NOW)
  db.prepare(
    "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)",
  ).run(input.wsId, input.srcId, NOW)
  db.prepare(
    "insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?)",
  ).run(input.wsId, input.docId, input.srcId, input.locator, input.title, NOW)
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
     values (?, ?, ?, 1, ?, 128, 1, 'published', ?, ?, ?)`,
  ).run(input.wsId, input.dvId, input.docId, input.pdfSha, input.publishSeq, NOW, NOW)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(
    input.dvId,
    input.wsId,
    input.docId,
  )
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(
    input.wsId,
    input.dvId,
  )
}

interface SeedItemInput {
  readonly wsId: Id<"ws">
  readonly docId: Id<"doc">
  readonly dvId: Id<"dv">
  readonly itemId: Id<"itm">
  readonly itvId: Id<"itv">
  readonly ordinal?: number
  readonly title: string
  readonly summary: string
  readonly searchText: string
  readonly metric: string
  readonly period: string
  readonly value: number
}

function seedTableItemInDb(db: SqlDbLike, input: SeedItemInput): void {
  const rowHdrId = `${input.itvId}.r1c0`
  const colHdrId = `${input.itvId}.r0c1`
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(
    input.wsId,
    input.itemId,
    input.docId,
    NOW,
  )
  db.prepare(
    `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
     values (?, ?, ?, ?, 1, ?, 'table', ?, 1, ?, ?, 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
  ).run(input.wsId, input.itvId, input.itemId, input.dvId, input.ordinal ?? 0, input.title, input.summary, input.searchText, NOW)
  db.prepare(
    "insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 2, 2, 1, 1, 'text_layer')",
  ).run(input.wsId, input.itvId)
  db.prepare(
    `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, row_path_json, col_path_json, row_header_ids_json, col_header_ids_json, status, source)
     values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Metric', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 0, 1, 1, 1, 1, 0, 0, ?, null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 0, 1, 1, 1, 0, 0, ?, null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 1, 1, 1, 0, 0, 0, ?, ?, 'pos', '%', 1, ?, ?, ?, ?, ?, 'labelled', 'text_layer')`,
  ).run(
    input.wsId, input.itvId,
    input.wsId, input.itvId, input.period,
    input.wsId, input.itvId, input.metric,
    input.wsId, input.itvId, `${String(input.value)}%`, input.value, input.period,
    JSON.stringify([input.metric]), JSON.stringify([input.period]),
    JSON.stringify([rowHdrId]), JSON.stringify([colHdrId]),
  )
}

function hexSha(n: number): string {
  return n.toString(16).padStart(64, "0")
}

function medianMs(values: readonly number[]): number {
  const sorted = [...values].toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

async function seedDecoys(
  h: Awaited<ReturnType<typeof createChatHarness>>,
  params: { readonly srcId: Id<"src">; readonly count: number; readonly topic: string; readonly startSeq: number },
): Promise<readonly { readonly dvId: Id<"dv">; readonly itvId: Id<"itv"> }[]> {
  const wsId = h.principal.workspaceId
  const seeded: { readonly dvId: Id<"dv">; readonly itvId: Id<"itv"> }[] = []
  await h.writer.write((db) => {
    for (let i = 0; i < params.count; i += 1) {
      const seq = params.startSeq + i
      const docId = h.container.idGen.next("doc")
      const dvId = h.container.idGen.next("dv")
      const itemId = h.container.idGen.next("itm")
      const itvId = h.container.idGen.next("itv")
      const repeated = `${params.topic} ${params.topic} ${params.topic} ${params.topic}`
      seedPublishedDoc(db, {
        wsId, srcId: params.srcId, docId, dvId,
        title: `Decoy ${params.topic} Report ${String(seq)}`,
        locator: `decoy-${params.topic}-${String(seq)}.pdf`,
        pdfSha: hexSha(seq),
        publishSeq: seq,
      })
      seedTableItemInDb(db, {
        wsId, docId, dvId, itemId, itvId,
        title: `${repeated} Decoy Table ${String(seq)}`,
        summary: `${repeated} DECOY_MARKER_${String(seq)}`,
        searchText: `${repeated} ${repeated} DECOY_MARKER_${String(seq)}`,
        metric: `Decoy${params.topic}${String(seq)}`,
        period: "2024",
        value: 80 + i,
      })
      seeded.push({ dvId, itvId })
    }
  })
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: `idx-decoys-${params.topic}` }
  for (const s of seeded) {
    await h.container.services.index?.indexKeywordForVersion(scope, s.dvId)
  }
  return seeded
}

describe("C3 pre-ranking pinned-version scoped retrieval", () => {
  it("returns the relevant selected item even when >12 higher-scoring unselected decoys exist, and returns empty for empty scope", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const decoys = await seedDecoys(h, { srcId, count: 20, topic: "inflation", startSeq: 1 })

    const selDoc = h.container.idGen.next("doc")
    const selDv = h.container.idGen.next("dv")
    const selItem = h.container.idGen.next("itm")
    const selItv = h.container.idGen.next("itv")
    await h.writer.write((db) => {
      seedPublishedDoc(db, {
        wsId, srcId, docId: selDoc, dvId: selDv,
        title: "Selected Macro Review", locator: "selected-macro.pdf", pdfSha: hexSha(999), publishSeq: 999,
      })
      // Deliberately lower BM25 score (longer boilerplate, single mention of "inflation")
      const filler = "quarterly macroeconomic commentary covering structural fiscal balance regional output trade logistics ".repeat(4)
      seedTableItemInDb(db, {
        wsId, docId: selDoc, dvId: selDv, itemId: selItem, itvId: selItv,
        title: "Macro Overview Table",
        summary: `${filler} inflation`,
        searchText: `${filler} inflation`,
        metric: "Headline CPI",
        period: "2024",
        value: 2.9,
      })
    })
    await h.container.services.index?.indexKeywordForVersion(
      { workspaceId: wsId, actor: { kind: "user", userId: h.principal.userId }, requestId: "idx-sel" },
      selDv,
    )

    const { search, itemData } = h.container.services
    if (!search || !itemData) throw new Error("Missing search or itemData service")
    const deps = { writer: h.writer, search, itemData }

    // Unscoped top 12 is completely saturated by the 20 higher-scoring decoys (selected item is NOT in top 12!)
    const unscopedTop12 = await search.search(h.principal, { q: "inflation", mode: "keyword", limit: 12 }, { requestId: "unscoped-check" })
    expect(unscopedTop12.data).toHaveLength(12)
    expect(unscopedTop12.data.some((hit) => hit.documentVersionId === selDv)).toBe(false)

    // Scoped retrieval MUST filter BEFORE ranking & truncation so the selected document wins!
    const scoped = await retrieve(deps, h.principal, {
      query: "inflation",
      requestId: "scoped-check",
      allowedVersionIds: new Set([selDv]),
    })
    expect(scoped.map((item) => item.itemVersionId)).toEqual([selItv])
    for (const d of decoys) {
      expect(scoped.some((item) => item.itemVersionId === d.itvId)).toBe(false)
    }

    // Empty pinned scope MUST return 0 results and never expand to the library
    const emptyScoped = await retrieve(deps, h.principal, {
      query: "inflation",
      requestId: "empty-scope-check",
      allowedVersionIds: new Set(),
    })
    expect(emptyScoped).toEqual([])
  })

  it("enforces pinned version scope before ranking on both initial retrieval and planner nextQuery follow-ups", async (ctx) => {
    let planRound = 0
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        planRound += 1
        return {
          kind: "ok",
          payload: {
            text: JSON.stringify({ requested: [], nextQuery: planRound === 1 ? "wages" : null }),
            finishReason: "STOP",
          },
          actualModel: req.model,
          actualProvider: "Google AI Studio",
          inputTokens: 120,
          outputTokens: 20,
          providerCostUsd: 0.01,
          latencyMs: 10,
        }
      }
      return {
        kind: "ok",
        payload: { text: JSON.stringify({ sentences: [] }), finishReason: "STOP" },
        actualModel: req.model,
        actualProvider: "Google AI Studio",
        inputTokens: 150,
        outputTokens: 20,
        providerCostUsd: 0.01,
        latencyMs: 10,
      }
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const infDecoys = await seedDecoys(h, { srcId, count: 16, topic: "inflation", startSeq: 1 })
    const wageDecoys = await seedDecoys(h, { srcId, count: 16, topic: "wages", startSeq: 101 })

    const selDoc = h.container.idGen.next("doc")
    const selDv = h.container.idGen.next("dv")
    const selInfItv = h.container.idGen.next("itv")
    const selWageItv = h.container.idGen.next("itv")
    await h.writer.write((db) => {
      seedPublishedDoc(db, {
        wsId, srcId, docId: selDoc, dvId: selDv,
        title: "Pinned Annual Outlook", locator: "pinned-outlook.pdf", pdfSha: hexSha(500), publishSeq: 500,
      })
      const filler = "broad domestic sector review covering transportation logistics energy supply chains ".repeat(4)
      seedTableItemInDb(db, {
        wsId, docId: selDoc, dvId: selDv, itemId: h.container.idGen.next("itm"), itvId: selInfItv,
        title: "Selected Price Index", summary: `${filler} inflation`, searchText: `${filler} inflation`,
        metric: "Core CPI", period: "2024", value: 3.2,
      })
      seedTableItemInDb(db, {
        wsId, docId: selDoc, dvId: selDv, itemId: h.container.idGen.next("itm"), itvId: selWageItv, ordinal: 1,
        title: "Selected Labor Summary", summary: `${filler} wages`, searchText: `${filler} wages`,
        metric: "Nominal Wages", period: "2024", value: 4.1,
      })
    })
    await h.container.services.index?.indexKeywordForVersion(
      { workspaceId: wsId, actor: { kind: "user", userId: h.principal.userId }, requestId: "idx-pinned" },
      selDv,
    )

    const cnvRes = await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: selDoc, documentVersionId: selDv }] },
    })
    expect(cnvRes.status).toBe(201)
    const cnv = (await cnvRes.json()) as { readonly id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to inflation?" },
    })
    expect(turnRes.status).toBe(202)
    await drainWorkerJobs(h.container)

    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.plan", "answer.write"])
    const writeReq = transport.requests[2]
    const writePayload = writeReq?.payload as { readonly messages: readonly { readonly content: string }[] }
    const userContent = writePayload.messages[1]?.content ?? ""
    expect(userContent).toContain(`<doc id="${selInfItv}">`)
    expect(userContent).toContain(`<doc id="${selWageItv}">`)
    expect(userContent).not.toContain("DECOY_MARKER_")
    for (const d of [...infDecoys, ...wageDecoys]) {
      expect(userContent).not.toContain(d.itvId)
      expect(userContent).not.toContain(d.dvId)
    }
  })

  it("scopes counts, facets, and coverage to pinned versions and benchmarks scoped vs unscoped search reproducibly", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    await seedDecoys(h, { srcId, count: 60, topic: "inflation", startSeq: 1 })

    const selDocs: { readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly itvId: Id<"itv"> }[] = []
    await h.writer.write((db) => {
      for (let i = 0; i < 2; i += 1) {
        const seq = 700 + i
        const docId = h.container.idGen.next("doc")
        const dvId = h.container.idGen.next("dv")
        const itvId = h.container.idGen.next("itv")
        seedPublishedDoc(db, {
          wsId, srcId, docId, dvId,
          title: `Pinned Benchmark Report ${String(i + 1)}`,
          locator: `pinned-bench-${String(i + 1)}.pdf`,
          pdfSha: hexSha(seq),
          publishSeq: seq,
        })
        seedTableItemInDb(db, {
          wsId, docId, dvId, itemId: h.container.idGen.next("itm"), itvId,
          title: `Pinned Inflation Benchmark ${String(i + 1)}`,
          summary: `benchmark inflation series ${String(i + 1)}`,
          searchText: `benchmark inflation series ${String(i + 1)}`,
          metric: `PinnedCPI${String(i + 1)}`,
          period: "2024",
          value: 2.5 + i,
        })
        selDocs.push({ docId, dvId, itvId })
      }
    })
    const idxScope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "idx-bench" }
    for (const s of selDocs) {
      await h.container.services.index?.indexKeywordForVersion(idxScope, s.dvId)
    }

    const search = h.container.services.search
    if (!search) throw new Error("Missing search service")
    const pinnedVersionIds = selDocs.map((s) => s.dvId)

    const unscopedRes = await search.search(h.principal, { q: "inflation", mode: "keyword", limit: 12 }, { requestId: "bench-unscoped-0" })
    const scopedRes = await search.search(
      h.principal,
      { q: "inflation", mode: "keyword", limit: 12, filters: { documentVersionIds: pinnedVersionIds } },
      { requestId: "bench-scoped-0" },
    )
    expect(unscopedRes.meta.total.value).toBe(62)
    expect(unscopedRes.meta.coverage.total).toBe(62)
    expect(scopedRes.meta.total).toEqual({ value: 2, exact: true })
    expect(scopedRes.meta.coverage.total).toBe(2)
    expect(scopedRes.facets.kinds).toEqual({ chart: 0, table: 2 })
    expect(scopedRes.facets.documents.map((d) => d.id).toSorted()).toEqual(selDocs.map((s) => s.docId).toSorted())
    expect(scopedRes.data.map((hit) => hit.itemVersionId).toSorted()).toEqual(selDocs.map((s) => s.itvId).toSorted())

    const iterations = 25
    const unscopedTimes: number[] = []
    const scopedTimes: number[] = []
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now()
      await search.search(h.principal, { q: "inflation", mode: "keyword", limit: 12 }, { requestId: `u-${String(i)}` })
      unscopedTimes.push(performance.now() - t0)

      const t1 = performance.now()
      const res = await search.search(
        h.principal,
        { q: "inflation", mode: "keyword", limit: 12, filters: { documentVersionIds: pinnedVersionIds } },
        { requestId: `s-${String(i)}` },
      )
      scopedTimes.push(performance.now() - t1)
      expect(res.data.every((hit) => pinnedVersionIds.includes(hit.documentVersionId))).toBe(true)
    }
    const unscopedMedianMs = medianMs(unscopedTimes)
    const scopedMedianMs = medianMs(scopedTimes)
    expect(unscopedMedianMs).toBeGreaterThanOrEqual(0)
    expect(scopedMedianMs).toBeGreaterThanOrEqual(0)
    expect(scopedMedianMs).toBeLessThan(100)
    process.stdout.write(
      `[C3_SCOPED_BENCH] docs=62 pinned=2 iters=${String(iterations)} unscopedMedianMs=${unscopedMedianMs.toFixed(3)} scopedMedianMs=${scopedMedianMs.toFixed(3)}\n`,
    )
  })
})
