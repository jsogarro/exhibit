import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { ConversationServiceError } from "../../../core/application/chat/errors"
import type { Id } from "../../../core/domain/ids"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import { drainWorkerJobs } from "../ingest/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "0.50",
}

function captureError(fn: () => unknown): unknown {
  try {
    fn()
    return null
  } catch (err) {
    return err
  }
}

function seedPublishedPdf(
  db: SqlDbLike,
  params: {
    readonly wsId: string
    readonly docId: string
    readonly dvId: string
    readonly srcId: string
    readonly title: string
    readonly locator: string
    readonly pdfSha: string
    readonly manifestSha?: string | null
    readonly now: string
    readonly state?: "published" | "staged"
    readonly deletedAt?: string | null
  },
) {
  const { wsId, docId, dvId, srcId, title, locator, pdfSha, manifestSha = null, now, state = "published", deletedAt = null } = params
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)",
  ).run(wsId, pdfSha, pdfSha, now)
  if (manifestSha) {
    db.prepare(
      "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 64, 'application/json', ?, ?)",
    ).run(wsId, manifestSha, manifestSha, now)
  }
  db.prepare(
    "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)",
  ).run(wsId, srcId, now)
  db.prepare(
    "insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, ?, ?, ?, ?)",
  ).run(wsId, docId, srcId, locator, title, now, deletedAt)
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, manifest_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
     values (?, ?, ?, 1, ?, ?, 128, 1, ?, ?, ?, ?)`,
  ).run(wsId, dvId, docId, pdfSha, manifestSha, state, state === "published" ? Math.floor(Math.random() * 100000) + 1 : null, now, state === "published" ? now : null)
  if (state === "published") {
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
  }
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
}

async function seedIndexedTableItem(params: {
  readonly h: Awaited<ReturnType<typeof createChatHarness>>
  readonly docId: Id<"doc">
  readonly dvId: Id<"dv">
  readonly itemId: Id<"itm">
  readonly itvId: Id<"itv">
  readonly title: string
  readonly metric: string
  readonly value: number
  readonly now: string
}) {
  const { h, docId, dvId, itemId, itvId, title, metric, value, now } = params
  const wsId = h.principal.workspaceId
  await h.writer.write((db) => {
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, itemId, docId, now)
    db.prepare(
      `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
       values (?, ?, ?, ?, 1, 0, 'table', ?, 1, ?, ?, 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
    ).run(wsId, itvId, itemId, dvId, title, `${metric} ${String(value)}`, `${title} ${metric} 2025`, now)
    db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 2, 2, 1, 1, 'text_layer')").run(wsId, itvId)
    db.prepare(
      `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, row_path_json, col_path_json, status, source)
       values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Metric', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
              (?, ?, 0, 1, 1, 1, 1, 0, 0, '2025', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
              (?, ?, 1, 0, 1, 1, 1, 0, 0, ?, null, 'na', '[]', '[]', 'labelled', 'text_layer'),
              (?, ?, 1, 1, 1, 1, 0, 0, 0, ?, ?, 'pos', ?, '["2025"]', 'labelled', 'text_layer')`,
    ).run(wsId, itvId, wsId, itvId, wsId, itvId, metric, wsId, itvId, String(value), value, JSON.stringify([metric]))
  })
  await h.container.services.index?.indexKeywordForVersion(
    { workspaceId: wsId, actor: { kind: "user", userId: h.principal.userId }, requestId: `idx-${dvId}` },
    dvId,
  )
}

describe("C2 scoped conversations API, pinned editions, atomic turns, and pre-C3 scope guard", () => {
  it("creates, lists, and fetches paged scoped conversations; rejects empty/unpublished/duplicate/trashed sources", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const docStaged = h.container.idGen.next("doc")
    const dvStaged = h.container.idGen.next("dv")
    const docTrashed = h.container.idGen.next("doc")
    const dvTrashed = h.container.idGen.next("dv")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Inflation Report", locator: "inf.pdf", pdfSha: "1".repeat(64), now })
      seedPublishedPdf(db, { wsId, docId: docStaged, dvId: dvStaged, srcId, title: "Draft PDF", locator: "draft.pdf", pdfSha: "2".repeat(64), now, state: "staged" })
      seedPublishedPdf(db, { wsId, docId: docTrashed, dvId: dvTrashed, srcId, title: "Trashed PDF", locator: "trash.pdf", pdfSha: "3".repeat(64), now, deletedAt: now })
    })

    // Empty sources rejected
    expect((await h.callApi("POST", "/v1/conversations", { body: { sources: [] } })).status).toBe(400)
    // Staged source rejected
    expect((await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docStaged, documentVersionId: dvStaged }] } })).status).toBe(409)
    // Trashed source rejected
    expect((await h.callApi("POST", "/v1/conversations", { body: { sources: [{ documentId: docTrashed, documentVersionId: dvTrashed }] } })).status).toBe(404)
    // Duplicate document rejected
    expect(
      (await h.callApi("POST", "/v1/conversations", {
        body: { sources: [{ documentId: doc1, documentVersionId: dv1 }, { documentId: doc1, documentVersionId: dv1 }] },
      })).status,
    ).toBe(400)

    // Valid published PDF succeeds
    const createdRes = await h.callApi("POST", "/v1/conversations", {
      body: { title: "Inflation Q&A", sources: [{ documentId: doc1, documentVersionId: dv1 }] },
    })
    expect(createdRes.status).toBe(201)
    const created = (await createdRes.json()) as {
      readonly id: string
      readonly scopeStatus: string
      readonly sources: readonly { readonly documentId: string; readonly documentVersionId: string; readonly contentRevision: string; readonly status: string }[]
    }
    expect(created.id).toMatch(/^cnv_/)
    expect(created.scopeStatus).toBe("valid")
    expect(created.sources).toHaveLength(1)
    expect(created.sources[0]?.contentRevision).toMatch(/^[0-9a-f]{64}$/)
    expect(created.sources[0]?.status).toBe("valid")

    const listRes = await h.callApi("GET", "/v1/conversations")
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as { readonly data: readonly { readonly id: string }[] }
    expect(listed.data.map((c) => c.id)).toEqual([created.id])

    const getRes = await h.callApi("GET", `/v1/conversations/${created.id}`)
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toMatchObject({ id: created.id, scopeStatus: "valid", turns: [], turnsPage: { hasMore: false, nextCursor: null } })
  })

  it("commits turn+ask+job+starting-reservation+replay atomically, uses starting reservation once, enforces idempotency/concurrency/destination, and blocks unscoped evidence before C3", async (ctx) => {
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return {
          kind: "ok",
          payload: { text: JSON.stringify({ requested: [], nextQuery: null }), finishReason: "STOP" },
          actualModel: req.model,
          actualProvider: "Google AI Studio",
          inputTokens: 100,
          outputTokens: 20,
          providerCostUsd: 0.02,
          latencyMs: 10,
        }
      }
      return {
        kind: "ok",
        payload: { text: JSON.stringify({ sentences: [] }), finishReason: "STOP" },
        actualModel: req.model,
        actualProvider: "Google AI Studio",
        inputTokens: 100,
        outputTokens: 20,
        providerCostUsd: 0.03,
        latencyMs: 10,
      }
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: TEST_CONFIG,
      overrides: { gatewayTransport: transport },
    })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const docSel = h.container.idGen.next("doc")
    const dvSel = h.container.idGen.next("dv")
    const docDecoy = h.container.idGen.next("doc")
    const dvDecoy = h.container.idGen.next("dv")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: docSel, dvId: dvSel, srcId, title: "Selected Report", locator: "sel.pdf", pdfSha: "4".repeat(64), now })
      seedPublishedPdf(db, { wsId, docId: docDecoy, dvId: dvDecoy, srcId, title: "Unselected Decoy Secret", locator: "decoy.pdf", pdfSha: "5".repeat(64), now })
    })
    const selItv = h.container.idGen.next("itv")
    const decoyItv = h.container.idGen.next("itv")
    await seedIndexedTableItem({
      h, docId: docSel, dvId: dvSel, itemId: h.container.idGen.next("itm"), itvId: selItv,
      title: "Selected CPI Table", metric: "SelectedCPI", value: 3.1, now,
    })
    await seedIndexedTableItem({
      h, docId: docDecoy, dvId: dvDecoy, itemId: h.container.idGen.next("itm"), itvId: decoyItv,
      title: "DecoyCPI Secret Table", metric: "DecoyCPI", value: 99.9, now,
    })

    const cnvRes = await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docSel, documentVersionId: dvSel }] },
    })
    expect(cnvRes.status).toBe(201)
    const cnv = (await cnvRes.json()) as { readonly id: string }

    // Wrong destination fingerprint rejected with 409 and zero reservations
    const badDest = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What is CPI?", expectedDestinationFingerprint: "wrong-fp" },
      headers: { "idempotency-key": "idem-bad-dest-0000000001" },
    })
    expect(badDest.status).toBe(409)
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=?").all(wsId))).toHaveLength(0)

    // Append turn with explicit idempotency key
    const idemKey = "idem-turn-one-0000000001"
    const turnRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Compare SelectedCPI and DecoyCPI in 2025" },
      headers: { "idempotency-key": idemKey },
    })
    expect(turnRes.status).toBe(202)
    const turn1 = (await turnRes.json()) as { readonly id: string; readonly seq: number; readonly askId: string; readonly jobId: string; readonly state: string }
    expect(turn1.seq).toBe(1)
    expect(turn1.state).toBe("queued")

    // Exactly 1 starting reservation committed atomically
    const rsvBeforeRun = h.writer.readOnly((db) =>
      db.prepare("select id, state, micros from usage_reservation where workspace_id=? and job_id=?").all(wsId, turn1.jobId) as { id: string; state: string; micros: number }[],
    )
    expect(rsvBeforeRun).toHaveLength(1)
    expect(rsvBeforeRun[0]).toMatchObject({ state: "held", micros: 50_000 })

    // Duplicate replay with same key & body returns exact same 202 without new turn/reservation
    const replayRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Compare SelectedCPI and DecoyCPI in 2025" },
      headers: { "idempotency-key": idemKey },
    })
    expect(replayRes.status).toBe(202)
    expect(replayRes.headers.get("idempotent-replayed")).toBe("true")
    expect(((await replayRes.json()) as { id: string }).id).toBe(turn1.id)

    // Divergent replay with same key & different body rejected with 422 without charging
    const divergentRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Different question?" },
      headers: { "idempotency-key": idemKey },
    })
    expect(divergentRes.status).toBe(422)

    // Concurrent second turn while turn 1 is still active rejected with 409 without charging
    const concurrentRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Second overlapping turn?" },
      headers: { "idempotency-key": "idem-turn-two-0000000001" },
    })
    expect(concurrentRes.status).toBe(409)
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=?").all(wsId))).toHaveLength(1)

    // Run worker -> starting reservation used ONCE for plan, 1 fresh reservation for write = 2 total reservations (NOT 3!)
    await drainWorkerJobs(h.container)

    expect(transport.requests.map((r) => r.task)).toEqual(["answer.plan", "answer.write"])
    // Pre-C3 unscoped guard: selected evidence present in both requests; decoy absent independently of question
    const questionBlock = `<doc id="question">Compare SelectedCPI and DecoyCPI in 2025</doc>`
    for (const req of transport.requests) {
      const payload = req.payload as { readonly messages: readonly { readonly role: string; readonly content: string }[] }
      const userContent = payload.messages[1]?.content ?? ""
      expect(userContent).toContain(questionBlock)
      expect(userContent).toContain(`<doc id="${selItv}">`)
      expect(userContent).toContain("Selected CPI Table")
      expect(userContent).toContain(dvSel)
      expect(userContent).not.toContain(decoyItv)
      expect(userContent).not.toContain(dvDecoy)
      expect(userContent).not.toContain("DecoyCPI Secret Table")
      expect(userContent).not.toContain("Unselected Decoy Secret")
      const withoutQuestion = userContent.replace(questionBlock, "")
      expect(withoutQuestion).toContain(`<doc id="${selItv}">`)
      expect(withoutQuestion).toContain("Selected CPI Table")
      expect(withoutQuestion).toContain(dvSel)
      expect(withoutQuestion).not.toContain("DecoyCPI")
      expect(withoutQuestion).not.toContain(decoyItv)
      expect(withoutQuestion).not.toContain(dvDecoy)
    }

    const rsvAfterRun = h.writer.readOnly((db) =>
      db.prepare("select id, state from usage_reservation where workspace_id=? and job_id=? order by created_at asc, id asc").all(wsId, turn1.jobId) as { id: string; state: string }[],
    )
    expect(rsvAfterRun).toHaveLength(2)
    expect(rsvAfterRun.every((r) => r.state === "settled")).toBe(true)
    const startingRsvId = rsvBeforeRun[0]?.id
    expect(startingRsvId).toBeDefined()
    expect(rsvAfterRun.map((r) => r.id)).toContain(startingRsvId)
    const dispatches = h.writer.readOnly((db) =>
      db.prepare("select task, reservation_id, state from conversation_dispatch where workspace_id=? and turn_id=? order by attempt_no asc, id asc").all(wsId, turn1.id) as { task: string; reservation_id: string; state: string }[],
    )
    expect(dispatches).toHaveLength(2)
    expect(dispatches.find((d) => d.task === "answer.plan")).toMatchObject({ reservation_id: startingRsvId, state: "settled" })
    const writeDispatch = dispatches.find((d) => d.task === "answer.write")
    expect(writeDispatch?.state).toBe("settled")
    expect(writeDispatch?.reservation_id).not.toBe(startingRsvId)
    expect(rsvAfterRun.map((r) => r.id)).toContain(writeDispatch?.reservation_id)

    const fetched = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly id: string; readonly question: string; readonly state: string; readonly cost: { readonly settledMicros: number }; readonly exhibits: readonly unknown[] }[]
    }
    expect(fetched.turns).toHaveLength(1)
    expect(fetched.turns[0]).toMatchObject({
      id: turn1.id,
      question: "Compare SelectedCPI and DecoyCPI in 2025",
      state: "abstained",
      cost: { settledMicros: 50_000 },
      exhibits: [],
    })
  })

  it("pauses follow-ups on in-place edition re-read or trash, enforces stop/delete with ledger preservation, and isolates shares and foreign principals", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, title: "Report A", locator: "a.pdf", pdfSha: "6".repeat(64), manifestSha: "7".repeat(64), now })
    })

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] },
    })).json()) as { readonly id: string }

    // Authorize reads/mutations: share & foreign principals rejected without revealing existence
    const conversations = h.container.services.conversations
    expect(conversations).toBeDefined()
    const sharePrincipal = { kind: "share" as const, linkId: "shr_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"shr">, workspaceId: wsId }
    const foreignPrincipal = {
      kind: "user" as const,
      userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FA9" as Id<"usr">,
      workspaceId: wsId,
      role: "owner" as const,
      via: "local" as const,
    }
    const shareExistingErr = captureError(() => conversations?.get(sharePrincipal, cnv.id, {}))
    const shareAbsentErr = captureError(() => conversations?.get(sharePrincipal, h.container.idGen.next("cnv"), {}))
    expect(shareExistingErr).toBeInstanceOf(ConversationServiceError)
    expect(shareAbsentErr).toBeInstanceOf(ConversationServiceError)
    expect(shareExistingErr).toMatchObject({ status: 403, code: "forbidden" })
    expect(shareAbsentErr).toMatchObject({
      status: 403,
      code: "forbidden",
      message: (shareExistingErr as ConversationServiceError).message,
    })
    expect(conversations?.get(foreignPrincipal, cnv.id, {})).toBeNull()
    expect(conversations?.list(foreignPrincipal, {}).data).toEqual([])

    // Queue a turn and stop it idempotently
    const queued = (await (await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Will be stopped" },
      headers: { "idempotency-key": "idem-stop-turn-000000001" },
    })).json()) as { readonly id: string; readonly askId: string; readonly jobId: string }

    const stop1 = await h.callApi("POST", `/v1/conversations/${cnv.id}/stop`)
    expect(stop1.status).toBe(200)
    expect(await stop1.json()).toMatchObject({ conversationId: cnv.id, stopped: true, turnId: queued.id, state: "canceled" })
    // Second stop is idempotent
    const stop2 = await h.callApi("POST", `/v1/conversations/${cnv.id}/stop`)
    expect(stop2.status).toBe(200)
    // Starting reservation released on stop
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(wsId))).toHaveLength(0)

    // Simulate in-place re-read (manifest_sha256 changed) -> scope becomes stale, follow-up blocked with 409
    await h.writer.write((db) => {
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 64, 'application/json', ?, ?)").run(wsId, "8".repeat(64), "8".repeat(64), now)
      db.prepare("update document_version set manifest_sha256 = ? where workspace_id = ? and id = ?").run("8".repeat(64), wsId, dv1)
    })
    const staleView = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as { readonly scopeStatus: string; readonly sources: readonly { readonly status: string }[] }
    expect(staleView.scopeStatus).toBe("stale")
    expect(staleView.sources[0]?.status).toBe("changed")
    const blockedFollowUp = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "Follow-up on changed edition" },
      headers: { "idempotency-key": "idem-stale-turn-00000001" },
    })
    expect(blockedFollowUp.status).toBe(409)

    // Insert a ledger row for the turn's ask, then delete conversation -> ask & turns deleted, usage_ledger preserved!
    await h.writer.write((db) => {
      db.prepare(
        `insert into usage_ledger (workspace_id, id, user_id, job_id, ask_id, request_id, task, source, rule_table_version, rule_id, model_requested, cache_hit, cost_micros, cost_source, status, created_at)
         values (?, ?, ?, ?, ?, 'req-1', 'answer.plan', 'api', 'tv1', 'r1', 'm1', 0, 12000, 'provider', 'ok', ?)`,
      ).run(wsId, h.container.idGen.next("ldg"), h.principal.userId, queued.jobId, queued.askId, now)
    })
    const delRes = await h.callApi("DELETE", `/v1/conversations/${cnv.id}`)
    expect(delRes.status).toBe(200)
    expect((await h.callApi("GET", `/v1/conversations/${cnv.id}`)).status).toBe(404)
    expect(h.writer.readOnly((db) => db.prepare("select id from ask where workspace_id=? and id=?").get(wsId, queued.askId))).toBeUndefined()
    expect(h.writer.readOnly((db) => db.prepare("select cost_micros from usage_ledger where workspace_id=? and ask_id=?").all(wsId, queued.askId))).toEqual([
      { cost_micros: 12_000 },
    ])
  })
})
