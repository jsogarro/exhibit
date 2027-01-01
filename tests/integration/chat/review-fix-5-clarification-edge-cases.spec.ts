import { describe, expect, it } from "vitest"

import { loadBoundedConversationContext } from "../../../core/application/chat/context"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { EvidenceItem } from "../../../core/domain/answer/binding"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import { emptyConversationContext } from "../../../core/domain/chat/context"
import { detectScopeAmbiguity, resolveFollowUpRetrievalQuery } from "../../../core/domain/chat/follow-up"
import type { Id } from "../../../core/domain/ids"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}
const NOW = "2027-01-01T12:00:00.000Z"

function seedReportWithTwoOverlappingSeries(
  db: SqlDbLike,
  ids: { readonly wsId: Id<"ws">; readonly srcId: Id<"src">; readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly itemId: Id<"itm">; readonly itvId: Id<"itv"> },
): void {
  const sha = "9".repeat(64)
  db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)").run(ids.wsId, sha, sha, NOW)
  db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)").run(ids.wsId, ids.srcId, NOW)
  db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'overlap.pdf', 'Overlap CPI Report', ?)").run(ids.wsId, ids.docId, ids.srcId, NOW)
  db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)").run(ids.wsId, ids.dvId, ids.docId, sha, NOW, NOW)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(ids.dvId, ids.wsId, ids.docId)
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ids.wsId, ids.dvId)
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(ids.wsId, ids.itemId, ids.docId, NOW)
  db.prepare(
    `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
     values (?, ?, ?, ?, 1, 0, 'table', 'CPI Overlap Table', 1, 'CPI and Core CPI 2024', 'CPI Core CPI 2024', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
  ).run(ids.wsId, ids.itvId, ids.itemId, ids.dvId, NOW)
  db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 3, 2, 1, 1, 'text_layer')").run(ids.wsId, ids.itvId)
  db.prepare(
    `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, row_path_json, col_path_json, row_header_ids_json, col_header_ids_json, status, source)
     values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Series', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 0, 1, 1, 1, 1, 0, 0, '2024', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 0, 1, 1, 1, 0, 0, 'CPI', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 1, 1, 1, 0, 0, 0, '3.0%', 3.0, 'pos', '%', 1, '2024', '["CPI"]', '["2024"]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 2, 0, 1, 1, 1, 0, 0, 'Core CPI', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 2, 1, 1, 1, 0, 0, 0, '2.6%', 2.6, 'pos', '%', 1, '2024', '["Core CPI"]', '["2024"]', '[]', '[]', 'labelled', 'text_layer')`,
  ).run(
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
    ids.wsId, ids.itvId,
  )
}

function insertSeedTurn(
  db: SqlDbLike,
  params: {
    readonly wsId: Id<"ws">
    readonly cnvId: Id<"cnv">
    readonly userId: Id<"usr">
    readonly seq: number
    readonly state: string
    readonly question: string
    readonly askId: Id<"ask">
    readonly jobId: Id<"job">
    readonly turnId: Id<"trn">
    readonly released: ReleasedAnswer
  },
): void {
  db.prepare("insert into ask (workspace_id, id, created_by, principal_json, question, state, released_json, created_at) values (?, ?, ?, '{}', ?, ?, ?, ?)").run(
    params.wsId, params.askId, params.userId, params.question, params.state, JSON.stringify(params.released), NOW,
  )
  db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ask.run', 'succeeded', ?, ?, '{}', ?, ?)").run(
    params.wsId, params.jobId, NOW, params.askId, NOW, NOW,
  )
  db.prepare(
    `insert into conversation_turn (workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id, destination_fingerprint, route_table_version, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fp', 'tv', ?)`,
  ).run(params.wsId, params.turnId, params.cnvId, params.userId, params.seq, params.question, params.state, params.askId, params.jobId, NOW)
}

describe("Review fix 5 follow-through: no revival of older clarification and exact candidate disambiguation", () => {
  it("does not revive an older pending clarification after a newer non-clarification or invalid-candidate abstention, while preserving older authorized completed context", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    const itemId = h.container.idGen.next("itm")
    const itvId = h.container.idGen.next("itv")

    await h.writer.write((db) => {
      seedReportWithTwoOverlappingSeries(db, { wsId, srcId, docId, dvId, itemId, itvId })
    })

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }

    const emptyWithheld = { count: 0, byReason: { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 } }
    const emptyCov = { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] }

    await h.writer.write((db) => {
      // Turn 1: authorized completed turn (MUST stay preserved!)
      const ask1 = h.container.idGen.next("ask")
      insertSeedTurn(db, {
        wsId, cnvId: cnv.id, userId: h.principal.userId, seq: 1, state: "completed",
        question: "What was CPI in 2024?", askId: ask1, jobId: h.container.idGen.next("job"), turnId: h.container.idGen.next("trn"),
        released: {
          askId: ask1, state: "answered", withheld: emptyWithheld,
          coverage: { ...emptyCov, found: ["CPI 2024"] },
          sentences: [{ id: "s1", text: "CPI, 2024: 3.0%.", refs: [{ documentVersionId: dvId, itemVersionId: itvId }], estimated: false }],
        },
      })
      // Turn 2: older clarification turn (MUST NOT be revived once Turn 3 abstained!)
      const ask2 = h.container.idGen.next("ask")
      insertSeedTurn(db, {
        wsId, cnvId: cnv.id, userId: h.principal.userId, seq: 2, state: "abstained",
        question: "What was inflation in 2024?", askId: ask2, jobId: h.container.idGen.next("job"), turnId: h.container.idGen.next("trn"),
        released: {
          askId: ask2, state: "abstained", withheld: emptyWithheld, coverage: emptyCov, sentences: [],
          clarification: { reason: "ambiguous_series", prompt: "Which one?", candidates: ["CPI", "Core CPI"], source: "scope_ambiguity" },
        },
      })
      // Turn 3: newer plain abstention with NO clarification
      const ask3 = h.container.idGen.next("ask")
      insertSeedTurn(db, {
        wsId, cnvId: cnv.id, userId: h.principal.userId, seq: 3, state: "abstained",
        question: "What was Mars GDP in 2024?", askId: ask3, jobId: h.container.idGen.next("job"), turnId: h.container.idGen.next("trn"),
        released: { askId: ask3, state: "abstained", withheld: emptyWithheld, coverage: emptyCov, sentences: [] },
      })
    })

    const ctxAfterPlainAbstain = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 4,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    // Turn 2 clarification MUST NOT be revived; Turn 1 completed context MUST be preserved
    expect(ctxAfterPlainAbstain.exchanges.map((e) => e.seq)).toEqual([1])
    expect(ctxAfterPlainAbstain.exchanges[0]?.pendingClarification).toBeUndefined()

    // Case B: Turn 4 is a newer clarification whose candidates are all unauthorized/invalid -> still MUST NOT revive Turn 2
    await h.writer.write((db) => {
      const ask4 = h.container.idGen.next("ask")
      insertSeedTurn(db, {
        wsId, cnvId: cnv.id, userId: h.principal.userId, seq: 4, state: "abstained",
        question: "Which nonexistent series?", askId: ask4, jobId: h.container.idGen.next("job"), turnId: h.container.idGen.next("trn"),
        released: {
          askId: ask4, state: "abstained", withheld: emptyWithheld, coverage: emptyCov, sentences: [],
          clarification: { reason: "ambiguous_series", prompt: "Which?", candidates: ["Revoked Series A", "Revoked Series B"], source: "planner" },
        },
      })
    })
    const ctxAfterInvalidClarif = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 5,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    expect(ctxAfterInvalidClarif.exchanges.map((e) => e.seq)).toEqual([1])
    expect(ctxAfterInvalidClarif.exchanges[0]?.pendingClarification).toBeUndefined()
  })

  it("matches exact candidate selection ('Core CPI' vs 'CPI') without false substring collision and suppresses repeat clarification", () => {
    const pendingCtx = {
      ...emptyConversationContext(),
      exchanges: [
        {
          turnId: "trn_1",
          seq: 1,
          question: "What was CPI in 2024?",
          answerText: "Pending clarification requested for prior question.",
          entities: [],
          periods: ["2024"],
          estimatedTokens: 30,
          pendingClarification: { reason: "ambiguous_series" as const, candidates: ["CPI", "Core CPI"] },
        },
      ],
    }

    // Exact click "Core CPI" wins over substring overlap with "CPI"
    const resolvedCore = resolveFollowUpRetrievalQuery("Core CPI", pendingCtx)
    expect(resolvedCore.usedPriorContext).toBe(true)
    expect(resolvedCore.explicitPeriods).toEqual(["2024"])
    expect(resolvedCore.retrievalQuery.toLowerCase()).toContain("core")
    expect(resolvedCore.retrievalQuery).toContain("2024")

    // Exact click "CPI" also wins cleanly
    const resolvedCpi = resolveFollowUpRetrievalQuery("CPI", pendingCtx)
    expect(resolvedCpi.usedPriorContext).toBe(true)
    expect(resolvedCpi.explicitPeriods).toEqual(["2024"])

    // Ambiguity check with overlapping fresh evidence ("CPI", "Core CPI", "Headline CPI") does NOT re-trigger on exact "Core CPI"
    const overlappingItem: EvidenceItem = {
      itemVersionId: "itv_overlap",
      documentId: "doc_1",
      documentVersionId: "dv_1",
      kind: "table",
      title: "CPI Overlap",
      documentEntities: [],
      cropUrl: "/v1/items/itm_overlap/crop",
      entitled: true,
      sourceDeleted: false,
      suspect: false,
      values: [
        { id: "c1", value: 3.0, unitKind: "percent", currency: null, scale: 1, status: "labelled", errorAbs: null, axisSpan: null, headers: ["CPI"], period: "2024" },
        { id: "c2", value: 2.6, unitKind: "percent", currency: null, scale: 1, status: "labelled", errorAbs: null, axisSpan: null, headers: ["Core CPI"], period: "2024" },
        { id: "c3", value: 3.2, unitKind: "percent", currency: null, scale: 1, status: "labelled", errorAbs: null, axisSpan: null, headers: ["Headline CPI"], period: "2024" },
      ],
    }
    expect(
      detectScopeAmbiguity({ question: "Core CPI", context: pendingCtx, items: [overlappingItem] }),
    ).toBeNull()
  })
})
