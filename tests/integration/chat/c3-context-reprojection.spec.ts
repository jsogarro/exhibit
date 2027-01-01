import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { loadBoundedConversationContext } from "../../../core/application/chat/context"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import type { Id } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}
const NOW = "2027-01-01T12:00:00.000Z"

function seedTwoYearReport(
  db: SqlDbLike,
  ids: {
    readonly wsId: Id<"ws">
    readonly srcId: Id<"src">
    readonly docId: Id<"doc">
    readonly dvId: Id<"dv">
    readonly itemId: Id<"itm">
    readonly itvId: Id<"itv">
  },
): void {
  const sha = "1".repeat(64)
  db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)").run(ids.wsId, sha, sha, NOW)
  db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(ids.wsId, ids.srcId, NOW)
  db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'cpi-2023-2024.pdf', 'Annual CPI Report', ?)").run(ids.wsId, ids.docId, ids.srcId, NOW)
  db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)").run(ids.wsId, ids.dvId, ids.docId, sha, NOW, NOW)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(ids.dvId, ids.wsId, ids.docId)
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ids.wsId, ids.dvId)
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(ids.wsId, ids.itemId, ids.docId, NOW)
  db.prepare(
    `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
     values (?, ?, ?, ?, 1, 0, 'table', 'Inflation Summary 2023-2024', 1, 'CPI inflation 2023 and 2024', 'Headline CPI inflation 2023 2024', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
  ).run(ids.wsId, ids.itvId, ids.itemId, ids.dvId, NOW)
  db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 2, 3, 1, 1, 'text_layer')").run(ids.wsId, ids.itvId)
  const r1c0 = `${ids.itvId}.r1c0`
  const r0c1 = `${ids.itvId}.r0c1`
  const r0c2 = `${ids.itvId}.r0c2`
  db.prepare(
    `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, row_path_json, col_path_json, row_header_ids_json, col_header_ids_json, status, source)
     values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Series', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 0, 1, 1, 1, 1, 0, 0, '2024', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 0, 2, 1, 1, 1, 0, 0, '2023', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 0, 1, 1, 1, 0, 0, 'Headline CPI', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 1, 1, 1, 0, 0, 0, '2.9%', 2.9, 'pos', '%', 1, '2024', '["Headline CPI"]', '["2024"]', ?, ?, 'labelled', 'text_layer'),
            (?, ?, 1, 2, 1, 1, 0, 0, 0, '3.4%', 3.4, 'pos', '%', 1, '2023', '["Headline CPI"]', '["2023"]', ?, ?, 'labelled', 'text_layer')`,
  ).run(
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId, JSON.stringify([r1c0]), JSON.stringify([r0c1]),
    ids.wsId, ids.itvId, JSON.stringify([r1c0]), JSON.stringify([r0c2]),
  )
}

describe("C3 bounded conversation context and follow-up resolution", () => {
  it("passes bounded untrusted prior exchange into follow-up turn, resolves changed period 2023, and prevents silent period drift", async (ctx) => {
    let planCount = 0
    let writeCount = 0
    let dvIdRef = ""
    let itvIdRef = ""
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        planCount += 1
        // Turn 1: asks 2024; Turn 2 ("And in 2023?"): planner returns both valid 2023 and a drifted 2024 pair
        const requested =
          planCount === 1
            ? [{ entity: "Headline CPI", period: "2024" }]
            : [
                { entity: "Headline CPI", period: "2023" },
                { entity: "Headline CPI", period: "2024" },
              ]
        return {
          kind: "ok",
          payload: { text: JSON.stringify({ requested, nextQuery: null }), finishReason: "STOP" },
          actualModel: req.model,
          actualProvider: "Google AI Studio",
          inputTokens: 120,
          outputTokens: 30,
          providerCostUsd: 0.01,
          latencyMs: 5,
        }
      }
      writeCount += 1
      const isTurn1 = writeCount === 1
      return {
        kind: "ok",
        payload: {
          text: JSON.stringify({
            sentences: [
              {
                kind: "numeric",
                sentenceId: isTurn1 ? "s1" : "s2",
                entity: "Headline CPI",
                metric: "Headline CPI",
                period: isTurn1 ? "2024" : "2023",
                value: isTurn1 ? 2.9 : 3.4,
                unit: { kind: "percent", scale: "one" },
                hedged: false,
                ref: {
                  documentVersionId: dvIdRef,
                  itemVersionId: itvIdRef,
                  cellId: `${itvIdRef}.${isTurn1 ? "r1c1" : "r1c2"}`,
                },
              },
            ],
          }),
          finishReason: "STOP",
        },
        actualModel: req.model,
        actualProvider: "Google AI Studio",
        inputTokens: 150,
        outputTokens: 40,
        providerCostUsd: 0.01,
        latencyMs: 5,
      }
    })

    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    const itemId = h.container.idGen.next("itm")
    const itvId = h.container.idGen.next("itv")
    dvIdRef = dvId
    itvIdRef = itvId

    await h.writer.write((db) => {
      seedTwoYearReport(db, { wsId, srcId, docId, dvId, itemId, itvId })
    })
    await h.container.services.index?.indexKeywordForVersion(
      { workspaceId: wsId, actor: { kind: "user", userId: h.principal.userId }, requestId: "idx-cpi" },
      dvId,
    )

    const cnv = (await (
      await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docId, documentVersionId: dvId }] } })
    ).json()) as { readonly id: string }

    // Turn 1: Headline CPI in 2024
    const t1Res = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What was Headline CPI in 2024?" },
    })
    expect(t1Res.status).toBe(202)
    await drainWorkerJobs(h.container)

    // Turn 2: Follow-up "And in 2023?"
    const t2Res = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "And in 2023?" },
    })
    expect(t2Res.status).toBe(202)
    await drainWorkerJobs(h.container)

    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.write", "answer.plan", "answer.write"])
    const turn2PlanPayload = transport.requests[2]?.payload as { readonly messages: readonly { readonly content: string }[] }
    const turn2PlanUser = turn2PlanPayload.messages[1]?.content ?? ""
    expect(turn2PlanUser).toContain(`<doc id="conversation_context">`)
    expect(turn2PlanUser).toContain("What was Headline CPI in 2024?")
    expect(turn2PlanUser).toContain("2.9%")

    const detail = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly {
        readonly seq: number
        readonly state: string
        readonly coverage: { readonly requested: readonly string[]; readonly found: readonly string[] } | null
      }[]
    }
    expect(detail.turns[0]?.state).toBe("completed")
    expect(detail.turns[1]?.state).toBe("completed")
    // Follow-up validated "Headline CPI 2023" and rejected silent period drift to "Headline CPI 2024"!
    expect(detail.turns[1]?.coverage?.requested).toEqual(["Headline CPI 2023"])
    expect(detail.turns[1]?.coverage?.found).toEqual(["Headline CPI 2023"])
  })

  it("withholds silently changed years in actual answers and never lets history serve as evidence", async (ctx) => {
    let writeCount = 0
    let dvIdRef = ""
    let itvIdRef = ""
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return {
          kind: "ok",
          payload: { text: JSON.stringify({ requested: [], nextQuery: null }), finishReason: "STOP" },
          actualModel: req.model,
          actualProvider: "Google AI Studio",
          inputTokens: 100,
          outputTokens: 20,
          providerCostUsd: 0.01,
          latencyMs: 5,
        }
      }
      writeCount += 1
      if (writeCount === 1) {
        return {
          kind: "ok",
          payload: {
            text: JSON.stringify({
              sentences: [
                {
                  kind: "numeric",
                  sentenceId: "s1",
                  entity: "Headline CPI",
                  metric: "Headline CPI",
                  period: "2024",
                  value: 2.9,
                  unit: { kind: "percent", scale: "one" },
                  hedged: false,
                  ref: { documentVersionId: dvIdRef, itemVersionId: itvIdRef, cellId: `${itvIdRef}.r1c1` },
                },
              ],
            }),
            finishReason: "STOP",
          },
          actualModel: req.model,
          actualProvider: "Google AI Studio",
          inputTokens: 120,
          outputTokens: 30,
          providerCostUsd: 0.01,
          latencyMs: 5,
        }
      }
      // Turn 2 asks "And in 2022?": model attempts BOTH silent period swap (2024 cell) AND unretrieved fabricated 2022 ref
      return {
        kind: "ok",
        payload: {
          text: JSON.stringify({
            sentences: [
              {
                kind: "numeric",
                sentenceId: "s-swap",
                entity: "Headline CPI",
                metric: "Headline CPI",
                period: "2024",
                value: 2.9,
                unit: { kind: "percent", scale: "one" },
                hedged: false,
                ref: { documentVersionId: dvIdRef, itemVersionId: itvIdRef, cellId: `${itvIdRef}.r1c1` },
              },
              {
                kind: "numeric",
                sentenceId: "s-hist",
                entity: "Headline CPI",
                metric: "Headline CPI",
                period: "2022",
                value: 6.5,
                unit: { kind: "percent", scale: "one" },
                hedged: false,
                ref: { documentVersionId: dvIdRef, itemVersionId: itvIdRef, cellId: `${itvIdRef}.r1c99` },
              },
            ],
          }),
          finishReason: "STOP",
        },
        actualModel: req.model,
        actualProvider: "Google AI Studio",
        inputTokens: 120,
        outputTokens: 30,
        providerCostUsd: 0.01,
        latencyMs: 5,
      }
    })

    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    const itemId = h.container.idGen.next("itm")
    const itvId = h.container.idGen.next("itv")
    dvIdRef = dvId
    itvIdRef = itvId

    await h.writer.write((db) => {
      seedTwoYearReport(db, { wsId, srcId, docId, dvId, itemId, itvId })
    })
    await h.container.services.index?.indexKeywordForVersion(
      { workspaceId: wsId, actor: { kind: "user", userId: h.principal.userId }, requestId: "idx-cpi-2" },
      dvId,
    )

    const cnv = (await (
      await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docId, documentVersionId: dvId }] } })
    ).json()) as { readonly id: string }

    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "What was Headline CPI in 2024?" } })
    await drainWorkerJobs(h.container)

    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "And in 2022?" } })
    await drainWorkerJobs(h.container)

    const detail = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(detail.turns[0]?.state).toBe("completed")
    expect(detail.turns[1]?.state).toBe("abstained")
    expect(detail.turns[1]?.answer?.sentences).toEqual([])
    expect(detail.turns[1]?.answer?.withheld.count).toBe(2)
    expect(detail.turns[1]?.answer?.withheld.byReason.mismatch).toBe(1)
    expect(detail.turns[1]?.answer?.withheld.byReason.no_evidence).toBe(1)
  })

  it("re-projects prior released answers under current access, excludes failed/abstained/trashed turns, and emits clarification on series ambiguity", async (ctx) => {
    const transport = createFakeGatewayTransport((req) => ({
      kind: "ok",
      payload: {
        text: JSON.stringify(req.task === "answer.plan" ? { requested: [], nextQuery: null } : { sentences: [] }),
        finishReason: "STOP",
      },
      actualModel: req.model,
      actualProvider: "Google AI Studio",
      inputTokens: 100,
      outputTokens: 20,
      providerCostUsd: 0.01,
      latencyMs: 5,
    }))
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    const itemId = h.container.idGen.next("itm")
    const itvId = h.container.idGen.next("itv")

    // Seed table with BOTH Headline CPI and Core CPI for 2023 -> ambiguous when asked "What was CPI in 2023?"
    await h.writer.write((db) => {
      seedTwoYearReport(db, { wsId, srcId, docId, dvId, itemId, itvId })
      const r2c0 = `${itvId}.r2c0`
      const r0c2 = `${itvId}.r0c2`
      db.prepare("update data_table set n_rows = 3 where workspace_id = ? and item_version_id = ?").run(wsId, itvId)
      db.prepare(
        `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, row_path_json, col_path_json, row_header_ids_json, col_header_ids_json, status, source)
         values (?, ?, 2, 0, 1, 1, 1, 0, 0, 'Core CPI', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
                (?, ?, 2, 2, 1, 1, 0, 0, 0, '4.1%', 4.1, 'pos', '%', 1, '2023', '["Core CPI"]', '["2023"]', ?, ?, 'labelled', 'text_layer')`,
      ).run(wsId, itvId, wsId, itvId, JSON.stringify([r2c0]), JSON.stringify([r0c2]))
    })
    await h.container.services.index?.indexKeywordForVersion(
      { workspaceId: wsId, actor: { kind: "user", userId: h.principal.userId }, requestId: "idx-ambig" },
      dvId,
    )

    const cnv = (await (
      await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docId, documentVersionId: dvId }] } })
    ).json()) as { readonly id: Id<"cnv"> }

    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "What was CPI in 2023?" } })
    await drainWorkerJobs(h.container)

    // Ambiguity detected -> answer.write skipped; clarification handoff populated!
    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan"])
    const detail = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(detail.turns[0]?.state).toBe("abstained")
    expect(detail.turns[0]?.answer?.clarification).toMatchObject({
      reason: "ambiguous_series",
      source: "scope_ambiguity",
      candidates: ["Core CPI", "Headline CPI"],
    })

    // Seed mixed history turns to test authorized re-projection & owner isolation directly
    const foreignUserId = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA9" as Id<"usr">
    await h.writer.write((db) => {
      const states: readonly { readonly seq: number; readonly state: string; readonly refVer: string; readonly text: string }[] = [
        { seq: 2, state: "failed", refVer: dvId, text: "Failed answer should never appear" },
        { seq: 3, state: "completed", refVer: "dv_REVOKED_VERSION", text: "Unselected/revoked version must be redacted" },
        { seq: 4, state: "completed", refVer: dvId, text: "Headline CPI, 2024: 2.9%." },
      ]
      for (const st of states) {
        const askId = h.container.idGen.next("ask")
        const jobId = h.container.idGen.next("job")
        const turnId = h.container.idGen.next("trn")
        const released: ReleasedAnswer = {
          askId,
          sentences: [{ id: "s1", text: st.text, refs: [{ documentVersionId: st.refVer, itemVersionId: itvId }], estimated: false }],
          withheld: { count: 0, byReason: { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 } },
          coverage: { requested: [], found: ["Headline CPI 2024"], missing: [], inaccessible: 0, excludedSuspect: [] },
          state: "answered",
        }
        db.prepare("insert into ask (workspace_id, id, created_by, principal_json, question, state, released_json, created_at) values (?, ?, ?, '{}', ?, ?, ?, ?)").run(
          wsId, askId, h.principal.userId, `Turn ${String(st.seq)} question`, st.state, JSON.stringify(released), NOW,
        )
        db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ask.run', 'succeeded', ?, ?, '{}', ?, ?)").run(
          wsId, jobId, NOW, askId, NOW, NOW,
        )
        db.prepare(
          `insert into conversation_turn (workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id, destination_fingerprint, route_table_version, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fp', 'tv', ?)`,
        ).run(wsId, turnId, cnv.id, h.principal.userId, st.seq, `Turn ${String(st.seq)} question`, st.state, askId, jobId, NOW)
      }
    })

    const ctxOwner = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 10,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    expect(ctxOwner.exchanges.map((e) => e.seq)).toEqual([4])
    expect(ctxOwner.exchanges[0]?.answerText).toContain("2.9%")

    const ctxForeign = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 10,
        ownerId: foreignUserId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    expect(ctxForeign.exchanges).toEqual([])
  })
})
