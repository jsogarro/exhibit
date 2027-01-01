import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { loadBoundedConversationContext } from "../../../core/application/chat/context"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import { resolveFollowUpRetrievalQuery } from "../../../core/domain/chat/follow-up"
import type { Id } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}
const NOW = "2027-01-01T12:00:00.000Z"

function seedDocAndItems(
  db: SqlDbLike,
  ids: {
    readonly wsId: Id<"ws">
    readonly srcId: Id<"src">
    readonly docId: Id<"doc">
    readonly dvId: Id<"dv">
    readonly chartItemId: Id<"itm">
    readonly chartItvId: Id<"itv">
    readonly tableItemId: Id<"itm">
    readonly tableItvId: Id<"itv">
  },
): void {
  const sha = "5".repeat(64)
  const cropSha = "6".repeat(64)
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?), (?, ?, 64, 'image/png', ?, ?)",
  ).run(ids.wsId, sha, sha, NOW, ids.wsId, cropSha, cropSha, NOW)
  db.prepare(
    "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)",
  ).run(ids.wsId, ids.srcId, NOW)
  db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'cpi-2024.pdf', 'Annual CPI Report', ?)").run(
    ids.wsId,
    ids.docId,
    ids.srcId,
    NOW,
  )
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
     values (?, ?, ?, 1, ?, 128, 2, 'published', 1, ?, ?)`,
  ).run(ids.wsId, ids.dvId, ids.docId, sha, NOW, NOW)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(ids.dvId, ids.wsId, ids.docId)
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok'), (?, ?, 2, 'ok')").run(
    ids.wsId,
    ids.dvId,
    ids.wsId,
    ids.dvId,
  )

  // Chart exhibit (display-only, zero observations)
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(
    ids.wsId,
    ids.chartItemId,
    ids.docId,
    NOW,
  )
  db.prepare(
    `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, caption, summary, search_text, crop_sha256, extraction_method, extraction_status, provenance_badge, status, created_at)
     values (?, ?, ?, ?, 1, 0, 'chart', 'Core CPI Inflation 2024', 1, 'Core CPI trend chart', 'Core CPI chart exhibit', 'Core CPI inflation chart 2024', ?, 'vision', 'complete', 'all_labelled', 'live', ?)`,
  ).run(ids.wsId, ids.chartItvId, ids.chartItemId, ids.dvId, cropSha, NOW)

  // Table with Core CPI (2023, 2024) and Headline CPI (2024)
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(
    ids.wsId,
    ids.tableItemId,
    ids.docId,
    NOW,
  )
  db.prepare(
    `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
     values (?, ?, ?, ?, 2, 0, 'table', 'CPI Series Table 2023-2024', 1, 'Core CPI and Headline CPI 2023 2024', 'Core CPI Headline CPI inflation 2023 2024', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
  ).run(ids.wsId, ids.tableItvId, ids.tableItemId, ids.dvId, NOW)
  db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 3, 3, 1, 1, 'text_layer')").run(
    ids.wsId,
    ids.tableItvId,
  )
  const r1c0 = `${ids.tableItvId}.r1c0`
  const r2c0 = `${ids.tableItvId}.r2c0`
  const r0c1 = `${ids.tableItvId}.r0c1`
  const r0c2 = `${ids.tableItvId}.r0c2`
  db.prepare(
    `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, row_path_json, col_path_json, row_header_ids_json, col_header_ids_json, status, source)
     values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Series', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 0, 1, 1, 1, 1, 0, 0, '2024', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 0, 2, 1, 1, 1, 0, 0, '2023', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 0, 1, 1, 1, 0, 0, 'Core CPI', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 1, 1, 1, 1, 0, 0, 0, '2.6%', 2.6, 'pos', '%', 1, '2024', '["Core CPI"]', '["2024"]', ?, ?, 'labelled', 'text_layer'),
            (?, ?, 1, 2, 1, 1, 0, 0, 0, '3.1%', 3.1, 'pos', '%', 1, '2023', '["Core CPI"]', '["2023"]', ?, ?, 'labelled', 'text_layer'),
            (?, ?, 2, 0, 1, 1, 1, 0, 0, 'Headline CPI', null, 'na', null, null, null, '[]', '[]', '[]', '[]', 'labelled', 'text_layer'),
            (?, ?, 2, 1, 1, 1, 0, 0, 0, '3.2%', 3.2, 'pos', '%', 1, '2024', '["Headline CPI"]', '["2024"]', ?, ?, 'labelled', 'text_layer')`,
  ).run(
    ids.wsId, ids.tableItvId,
    ids.wsId, ids.tableItvId,
    ids.wsId, ids.tableItvId,
    ids.wsId, ids.tableItvId,
    ids.wsId, ids.tableItvId, JSON.stringify([r1c0]), JSON.stringify([r0c1]),
    ids.wsId, ids.tableItvId, JSON.stringify([r1c0]), JSON.stringify([r0c2]),
    ids.wsId, ids.tableItvId,
    ids.wsId, ids.tableItvId, JSON.stringify([r2c0]), JSON.stringify([r0c1]),
  )
}

describe("Review fix 5: live authorized exhibit-only subject and pending clarification intent for follow-ups", () => {
  it("preserves live authorized exhibit-only subject for 'And in 2023?' follow-up with fresh retrieval and blocks stale/cross-source/unauthorized anchors", async (ctx) => {
    const capturedPlanPayloads: string[] = []
    let dvIdRef = ""
    let chartItvIdRef = ""
    let tableItvIdRef = ""
    let writeCount = 0

    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        capturedPlanPayloads.push(JSON.stringify(req.payload))
        const requested = capturedPlanPayloads.length === 1 ? [] : [{ entity: "Core CPI", period: "2023" }]
        return modelOutcome({ requested, nextQuery: null })
      }
      writeCount += 1
      if (writeCount === 1) {
        return modelOutcome({
          sentences: [],
          exhibits: [{ itemVersionId: chartItvIdRef, documentVersionId: dvIdRef, kind: "chart" }],
          requestedExhibitTypes: ["chart"],
        })
      }
      return modelOutcome({
        sentences: [
          {
            kind: "numeric",
            sentenceId: "s2",
            entity: "Core CPI",
            metric: "Core CPI",
            period: "2023",
            value: 3.1,
            unit: { kind: "percent", scale: "one" },
            hedged: false,
            ref: { documentVersionId: dvIdRef, itemVersionId: tableItvIdRef, cellId: `${tableItvIdRef}.r1c2` },
          },
        ],
      })
    })

    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    const chartItemId = h.container.idGen.next("itm")
    const chartItvId = h.container.idGen.next("itv")
    const tableItemId = h.container.idGen.next("itm")
    const tableItvId = h.container.idGen.next("itv")
    dvIdRef = dvId
    chartItvIdRef = chartItvId
    tableItvIdRef = tableItvId

    await h.writer.write((db) => {
      seedDocAndItems(db, { wsId, srcId, docId, dvId, chartItemId, chartItvId, tableItemId, tableItvId })
    })
    await h.container.searchIndex.ensure()
    await h.container.searchIndex.upsert([
      {
        docId: chartItvId,
        workspaceId: wsId,
        corpusId: h.container.searchIndex.info.corpusId,
        documentId: docId,
        documentVersionId: dvId,
        itemId: chartItemId,
        kind: "chart",
        title: "Core CPI Inflation 2024",
        caption: "Core CPI trend chart",
        text: "Core CPI Inflation 2024 chart",
      },
      {
        docId: tableItvId,
        workspaceId: wsId,
        corpusId: h.container.searchIndex.info.corpusId,
        documentId: docId,
        documentVersionId: dvId,
        itemId: tableItemId,
        kind: "table",
        title: "CPI Series Table 2023-2024",
        headers: "Core CPI Headline CPI 2023 2024",
        cells: "Core CPI 2.6% 3.1% Headline CPI 3.2%",
        text: "Core CPI Headline CPI 2023 2024 2.6% 3.1% 3.2%",
      },
    ])

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }

    // Turn 1: exhibit-only answer (0 sentences, 1 authorized chart)
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "Show me the Core CPI chart" } })
    await drainWorkerJobs(h.container)

    const afterTurn1 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null; readonly exhibits: readonly unknown[] }[]
    }
    expect(afterTurn1.turns[0]?.state).toBe("completed")
    expect(afterTurn1.turns[0]?.answer?.sentences).toEqual([])
    expect(afterTurn1.turns[0]?.exhibits).toHaveLength(1)

    // Turn 2: year follow-up "And in 2023?" MUST inherit Core CPI subject via context and retrieve 2023 freshly
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "And in 2023?" } })
    await drainWorkerJobs(h.container)

    expect(capturedPlanPayloads).toHaveLength(2)
    expect(capturedPlanPayloads[1]).toContain("conversation_context")
    expect(capturedPlanPayloads[1]).toContain("priorContextNotEvidence")
    expect(capturedPlanPayloads[1]).toContain("Core CPI Inflation 2024")
    expect(capturedPlanPayloads[1]).not.toMatch(/cropUrl|\/v1\/items\/.*\/crop|\/v1\/assets\//i)

    const afterTurn2 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(afterTurn2.turns[1]?.state).toBe("completed")
    expect(afterTurn2.turns[1]?.answer?.sentences[0]?.text).toContain("3.1%")

    // Negative controls on exhibit-only context: cross-source, stale revision, foreign owner, and ACL restriction
    const crossSourceCtx = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 2,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set(["dv_OTHER_SOURCE"]),
      }),
    )
    expect(crossSourceCtx.exchanges).toEqual([])

    const staleRevCtx = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 2,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
        pinnedRevisionsByVersionId: new Map([[dvId, "rev_mismatched"]]),
      }),
    )
    expect(staleRevCtx.exchanges).toEqual([])

    await h.writer.write((db) => {
      db.prepare("update item_version set acl_scope = 'restricted' where workspace_id = ? and id = ?").run(wsId, chartItvId)
    })
    const restrictedCtx = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 2,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    expect(restrictedCtx.exchanges).toEqual([])
  })

  it("preserves pending clarification intent for candidate selection ('Core CPI'), enforces inherited period, drops resolved/unauthorized candidates", async (ctx) => {
    const capturedPlanPayloads: string[] = []
    let dvIdRef = ""
    let tableItvIdRef = ""

    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        capturedPlanPayloads.push(JSON.stringify(req.payload))
        const requested = capturedPlanPayloads.length === 1 ? [] : [{ entity: "Core CPI", period: "2024" }]
        return modelOutcome({ requested, nextQuery: null })
      }
      return modelOutcome({
        sentences: [
          {
            kind: "numeric",
            sentenceId: "s_2024",
            entity: "Core CPI",
            metric: "Core CPI",
            period: "2024",
            value: 2.6,
            unit: { kind: "percent", scale: "one" },
            hedged: false,
            ref: { documentVersionId: dvIdRef, itemVersionId: tableItvIdRef, cellId: `${tableItvIdRef}.r1c1` },
          },
          {
            kind: "numeric",
            sentenceId: "s_2023_drift",
            entity: "Core CPI",
            metric: "Core CPI",
            period: "2023",
            value: 3.1,
            unit: { kind: "percent", scale: "one" },
            hedged: false,
            ref: { documentVersionId: dvIdRef, itemVersionId: tableItvIdRef, cellId: `${tableItvIdRef}.r1c2` },
          },
        ],
      })
    })

    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    const chartItemId = h.container.idGen.next("itm")
    const chartItvId = h.container.idGen.next("itv")
    const tableItemId = h.container.idGen.next("itm")
    const tableItvId = h.container.idGen.next("itv")
    dvIdRef = dvId
    tableItvIdRef = tableItvId

    await h.writer.write((db) => {
      seedDocAndItems(db, { wsId, srcId, docId, dvId, chartItemId, chartItvId, tableItemId, tableItvId })
    })
    await h.container.searchIndex.ensure()
    await h.container.searchIndex.upsert([
      {
        docId: tableItvId,
        workspaceId: wsId,
        corpusId: h.container.searchIndex.info.corpusId,
        documentId: docId,
        documentVersionId: dvId,
        itemId: tableItemId,
        kind: "table",
        title: "CPI Series Table 2023-2024",
        headers: "Core CPI Headline CPI 2023 2024",
        cells: "Core CPI 2.6% 3.1% Headline CPI 3.2%",
        text: "Core CPI Headline CPI 2023 2024 2.6% 3.1% 3.2%",
      },
    ])

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }

    // Turn 1: ambiguous series triggers clarification
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "What was CPI in 2024?" } })
    await drainWorkerJobs(h.container)

    const afterTurn1 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(afterTurn1.turns[0]?.state).toBe("abstained")
    expect(afterTurn1.turns[0]?.answer?.clarification?.candidates).toEqual(["Core CPI", "Headline CPI"])

    // Pending clarification context preserves original question, period 2024, and authorized candidates
    const pendingCtx = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 2,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    expect(pendingCtx.exchanges).toHaveLength(1)
    expect(pendingCtx.exchanges[0]?.question).toBe("What was CPI in 2024?")
    expect(pendingCtx.exchanges[0]?.periods).toContain("2024")
    expect(pendingCtx.exchanges[0]?.pendingClarification?.candidates).toEqual(["Core CPI", "Headline CPI"])

    const resolvedFollowUp = resolveFollowUpRetrievalQuery("Core CPI", pendingCtx)
    expect(resolvedFollowUp.usedPriorContext).toBe(true)
    expect(resolvedFollowUp.explicitPeriods).toEqual(["2024"])
    expect(resolvedFollowUp.retrievalQuery.toLowerCase()).toContain("core")
    expect(resolvedFollowUp.retrievalQuery).toContain("2024")

    const replacedPeriodFollowUp = resolveFollowUpRetrievalQuery("Core CPI in 2023", pendingCtx)
    expect(replacedPeriodFollowUp.usedPriorContext).toBe(true)
    expect(replacedPeriodFollowUp.explicitPeriods).toEqual(["2023"])
    expect(replacedPeriodFollowUp.retrievalQuery).toContain("2023")
    expect(replacedPeriodFollowUp.retrievalQuery).not.toContain("2024")

    // Cross-source / unauthorized negative check on pending clarification
    const crossSourcePending = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 2,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set(["dv_OTHER"]),
      }),
    )
    expect(crossSourcePending.exchanges).toEqual([])

    // Turn 2: clicking candidate "Core CPI" resolves the original 2024 question freshly without re-clarifying, and rejects 2023 drift
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, { body: { question: "Core CPI" } })
    await drainWorkerJobs(h.container)

    expect(capturedPlanPayloads).toHaveLength(2)
    expect(capturedPlanPayloads[1]).toContain("What was CPI in 2024?")
    expect(capturedPlanPayloads[1]).toContain("priorContextNotEvidence")

    const afterTurn2 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(afterTurn2.turns[1]?.state).toBe("completed")
    expect(afterTurn2.turns[1]?.answer?.clarification).toBeUndefined()
    expect(afterTurn2.turns[1]?.answer?.sentences.map((s) => s.text)).toEqual(["Core CPI Core CPI, 2024: 2.6%."])
    expect(afterTurn2.turns[1]?.answer?.withheld.count).toBe(1)

    // Once Turn 2 completed, Turn 1's old clarification is NO LONGER pending and is omitted from Turn 3 context
    const afterResolvedCtx = h.writer.readOnly((db) =>
      loadBoundedConversationContext(db, {
        workspaceId: wsId,
        conversationId: cnv.id,
        currentTurnSeq: 3,
        ownerId: h.principal.userId,
        allowedVersionIds: new Set([dvId]),
      }),
    )
    expect(afterResolvedCtx.exchanges.map((e) => e.seq)).toEqual([2])
  })
})
