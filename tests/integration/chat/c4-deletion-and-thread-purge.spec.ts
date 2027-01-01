import sharp from "sharp"
import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { scanCanaryResidue } from "../../../core/application/deletion/canary-scan"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeLocalAnswerRules } from "./helpers"

const NOW = "2027-01-01T12:00:00.000Z"

async function makePng(r: number, g: number, b: number): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 16, height: 12, channels: 4, background: { r, g, b, alpha: 1 } } })
      .png()
      .toBuffer(),
  )
}

async function seedDoc(
  h: Awaited<ReturnType<typeof createChatHarness>>,
  params: {
    readonly title: string
    readonly locator: string
    readonly prose: string
    readonly itemKind: "chart" | "table"
    readonly itemTitle: string
    readonly rgb: readonly [number, number, number]
  },
) {
  const wsId = h.principal.workspaceId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: `seed-${params.locator}` }
  const srcId = h.container.idGen.next("src")
  const docId = h.container.idGen.next("doc")
  const dvId = h.container.idGen.next("dv")
  const itemId = h.container.idGen.next("itm")
  const itemVersionId = h.container.idGen.next("itv")
  const pdfBytes = new TextEncoder().encode(`%PDF-1.4\n%${params.locator}\n%%EOF\n`)
  const pngBytes = await makePng(params.rgb[0], params.rgb[1], params.rgb[2])

  const lease = await h.container.leases.acquire("blobs", `c4-s5-${docId}`, 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  let pdfSha = ""
  let textSha = ""
  let cropSha = ""
  try {
    pdfSha = (await h.container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })).sha256
    textSha = (await h.container.blobs.put(scope, lease, new TextEncoder().encode(params.prose), { mime: "text/plain", maxBytes: 1024 * 1024 })).sha256
    cropSha = (await h.container.blobs.put(scope, lease, pngBytes, { mime: "image/png", maxBytes: 1024 * 1024 })).sha256
  } finally {
    await h.container.leases.release("blobs", `c4-s5-${docId}`, lease.epoch)
  }

  await h.writer.write((db) => {
    const seq = (
      db
        .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
        .get(wsId) as { readonly s: number }
    ).s
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Seed', '{}', ?)").run(wsId, srcId, NOW)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?)").run(
      wsId, docId, srcId, params.locator, params.title, NOW,
    )
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, seq, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare(
      `insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, text_sha256, status)
       values (?, ?, 1, 612, 792, 0, 1, ?, 'ok')`,
    ).run(wsId, dvId, textSha)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(
      wsId, itemId, docId, params.itemKind, NOW,
    )
    db.prepare(
      `insert into item_version (
         workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
         title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h,
         crop_sha256, crop_is_page_fallback, search_text, flags_json, extraction_method,
         extraction_status, confidence, provenance_badge, injection_suspect, acl_scope, status, created_at
       ) values (?, ?, ?, ?, 1, 1, ?, ?, 1, ?, ?, 0.1, 0.1, 0.8, 0.4, ?, 0, ?, '{}', 'vlm', 'figures_only', 'high', 'unresolved', 0, 'workspace', 'live', ?)`,
    ).run(wsId, itemVersionId, itemId, dvId, params.itemKind, params.itemTitle, params.itemTitle, params.itemTitle, cropSha, `${params.itemTitle} inflation`, NOW)
  })

  await h.container.services.index?.indexKeywordForVersion(
    { workspaceId: wsId, actor: { kind: "system", component: "test" }, requestId: `idx-${dvId}` },
    dvId,
  )
  const span = chunkPageTextSpans({
    hasher: h.container.hasher,
    workspaceId: wsId,
    corpusId: "crp_1",
    documentId: docId,
    documentVersionId: dvId,
    pageNo: 1,
    textSha256: textSha,
    rawText: params.prose,
  })[0]
  return { docId, dvId, itemId, itemVersionId, textSha, span }
}

describe("C4 deletion hooks (spans, exhibits, membership) and explicit thread deletion", () => {
  it("purges spans, exhibits, and membership cleanly for single- and mixed-source turns with zero canary residue", async (ctx) => {
    let nextDraft: Record<string, unknown> = { sentences: [] }
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      return modelOutcome(nextDraft)
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const canaryQuoteA = "CanaryQuoteAlpha9942 inflation surged in Q1."
    const quoteB = "SurvivingQuoteBeta7711 inflation eased in Q4."
    const docA = await seedDoc(h, {
      title: "Report Alpha CanaryTitle9942",
      locator: "alpha-canary.pdf",
      prose: canaryQuoteA,
      itemKind: "chart",
      itemTitle: "CanaryChart9942",
      rgb: [10, 50, 200],
    })
    const docB = await seedDoc(h, {
      title: "Report Beta",
      locator: "beta.pdf",
      prose: quoteB,
      itemKind: "table",
      itemTitle: "BetaTable7711",
      rgb: [200, 50, 10],
    })

    // 1. Mixed-source conversation turn citing BOTH docA (quote + chart) and docB (quote + table)
    nextDraft = {
      sentences: [
        {
          kind: "quote",
          sentenceId: "qa",
          quote: canaryQuoteA,
          spanRef: {
            spanId: docA.span.spanId,
            documentVersionId: docA.dvId,
            pageNo: 1,
            textSha256: docA.textSha,
            normStart: docA.span.normStart,
            normEnd: docA.span.normEnd,
          },
        },
        {
          kind: "quote",
          sentenceId: "qb",
          quote: quoteB,
          spanRef: {
            spanId: docB.span.spanId,
            documentVersionId: docB.dvId,
            pageNo: 1,
            textSha256: docB.textSha,
            normStart: docB.span.normStart,
            normEnd: docB.span.normEnd,
          },
        },
      ],
      exhibits: [
        { itemVersionId: docA.itemVersionId, documentVersionId: docA.dvId, kind: "chart" },
        { itemVersionId: docB.itemVersionId, documentVersionId: docB.dvId, kind: "table" },
      ],
    }
    const mixedConv = (await (await h.callApi("POST", "/v1/conversations", {
      body: {
        sources: [
          { documentId: docA.docId, documentVersionId: docA.dvId },
          { documentId: docB.docId, documentVersionId: docB.dvId },
        ],
      },
    })).json()) as { readonly id: string }
    await h.callApi("POST", `/v1/conversations/${mixedConv.id}/turns`, {
      body: { question: "Compare inflation quotes and exhibits" },
    })
    await drainWorkerJobs(h.container)

    // 2. Single-source display-only exhibit turn citing ONLY docA
    nextDraft = {
      sentences: [],
      exhibits: [{ itemVersionId: docA.itemVersionId, documentVersionId: docA.dvId, kind: "chart" }],
    }
    const singleConv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docA.docId, documentVersionId: docA.dvId }] },
    })).json()) as { readonly id: string }
    await h.callApi("POST", `/v1/conversations/${singleConv.id}/turns`, {
      body: { question: "Show me the inflation chart" },
    })
    await drainWorkerJobs(h.container)

    // 3. Purge docA completely + compact
    const deletion = h.container.services.deletion
    if (!deletion) throw new Error("Missing deletion service")
    await deletion.trashDocument(h.principal, docA.docId, { requestId: "purge-trash-a" })
    await deletion.purgeDocument({
      workspaceId: h.principal.workspaceId,
      documentId: docA.docId,
      ownerId: "c4-purge-test",
      deletedBy: h.principal.userId,
    })
    await drainWorkerJobs(h.container)

    // Verify mixed-source turn kept ONLY docB quote + table and withheld docA as source_deleted
    const mixedDetail = (await (await h.callApi("GET", `/v1/conversations/${mixedConv.id}`)).json()) as {
      readonly sources: readonly { readonly documentId: string }[]
      readonly turns: readonly {
        readonly state: string
        readonly exhibits: readonly { readonly itemVersionId: string }[]
        readonly answer: {
          readonly state: string
          readonly sentences: readonly { readonly id: string; readonly text: string | null }[]
          readonly withheld: { readonly count: number; readonly byReason: { readonly source_deleted: number } }
          readonly exhibits?: readonly { readonly itemVersionId: string }[]
        } | null
      }[]
    }
    expect(mixedDetail.sources.map((s) => s.documentId)).toEqual([docB.docId])
    expect(mixedDetail.turns[0].state).toBe("partial")
    expect(mixedDetail.turns[0].answer?.sentences.map((s) => s.id)).toEqual(["qb"])
    expect(mixedDetail.turns[0].answer?.withheld.byReason.source_deleted).toBe(1)
    expect(mixedDetail.turns[0].exhibits.map((e) => e.itemVersionId)).toEqual([docB.itemVersionId])
    expect(mixedDetail.turns[0].answer?.exhibits?.map((e) => e.itemVersionId)).toEqual([docB.itemVersionId])

    // Verify single-source display-only exhibit turn is abstained and scrubbed
    const singleDetail = (await (await h.callApi("GET", `/v1/conversations/${singleConv.id}`)).json()) as typeof mixedDetail
    expect(singleDetail.turns[0].state).toBe("abstained")
    expect(singleDetail.turns[0].answer).toBeNull()
    expect(singleDetail.turns[0].exhibits).toEqual([])

    // Verify ZERO canary residue of docA quote/title in catalog, index, or blobs
    const residue = scanCanaryResidue({
      dataRoot: h.container.config.CS_DATA_ROOT,
      needles: ["CanaryQuoteAlpha9942", "CanaryChart9942", "CanaryTitle9942"],
    })
    expect(residue.hits).toEqual([])
  })

  it("explicit thread deletion removes all thread content including replay projections while retaining non-content usage_ledger and audit_event records", async (ctx) => {
    let nextDraft: Record<string, unknown> = { sentences: [] }
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      return modelOutcome(nextDraft)
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const secretQuote = "SecretThreadQuote4419 inflation note."
    const secretQuestion = "SecretThreadQuestion8821 about inflation?"
    const doc = await seedDoc(h, {
      title: "Thread Delete Doc",
      locator: "thread-del.pdf",
      prose: secretQuote,
      itemKind: "chart",
      itemTitle: "ThreadChart4419",
      rgb: [30, 140, 60],
    })
    nextDraft = {
      sentences: [
        {
          kind: "quote",
          sentenceId: "q1",
          quote: secretQuote,
          spanRef: {
            spanId: doc.span.spanId,
            documentVersionId: doc.dvId,
            pageNo: 1,
            textSha256: doc.textSha,
            normStart: doc.span.normStart,
            normEnd: doc.span.normEnd,
          },
        },
      ],
      exhibits: [{ itemVersionId: doc.itemVersionId, documentVersionId: doc.dvId, kind: "chart" }],
    }

    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { title: "SecretThreadTitle8821", sources: [{ documentId: doc.docId, documentVersionId: doc.dvId }] },
    })).json()) as { readonly id: string }
    const turn = (await (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: secretQuestion },
    })).json()) as { readonly id: string; readonly askId: Id<"ask">; readonly jobId: Id<"job"> }
    await drainWorkerJobs(h.container)

    // Pre-delete: replay projection in idempotency_key contains the turn question
    const preIdem = h.writer.readOnly((db) =>
      db
        .prepare("select count(*) as n from idempotency_key where workspace_id = ? and instr(coalesce(response_json, ''), ?) > 0")
        .get(h.principal.workspaceId, secretQuestion) as { readonly n: number },
    ).n
    expect(preIdem).toBeGreaterThanOrEqual(1)

    const preLedger = h.writer.readOnly((db) =>
      db
        .prepare("select count(*) as n from usage_ledger where workspace_id = ? and ask_id = ?")
        .get(h.principal.workspaceId, turn.askId) as { readonly n: number },
    ).n
    expect(preLedger).toBeGreaterThanOrEqual(1)

    // Delete thread explicitly
    const delRes = await h.callApi("DELETE", `/v1/conversations/${conv.id}`)
    expect(delRes.status).toBe(200)
    expect((await h.callApi("GET", `/v1/conversations/${conv.id}`)).status).toBe(404)

    // Verify all thread content + replay projections + job/job_event content are scrubbed
    const postChecks = h.writer.readOnly((db) => {
      const wsId = h.principal.workspaceId
      const convRows = (db.prepare("select count(*) as n from conversation where workspace_id = ? and id = ?").get(wsId, conv.id) as { readonly n: number }).n
      const askRows = (db.prepare("select count(*) as n from ask where workspace_id = ? and id = ?").get(wsId, turn.askId) as { readonly n: number }).n
      const idemLeak = (
        db
          .prepare(
            `select count(*) as n from idempotency_key
             where workspace_id = ?
               and (instr(coalesce(response_json, ''), ?) > 0
                 or instr(coalesce(response_json, ''), ?) > 0
                 or instr(coalesce(response_json, ''), ?) > 0)`,
          )
          .get(wsId, secretQuestion, secretQuote, "SecretThreadTitle8821") as { readonly n: number }
      ).n
      const jobEventLeak = (
        db
          .prepare(
            `select count(*) as n from job_event
             where workspace_id = ? and job_id = ?
               and (instr(detail_json, ?) > 0 or instr(detail_json, ?) > 0)`,
          )
          .get(wsId, turn.jobId, secretQuestion, secretQuote) as { readonly n: number }
      ).n
      const ledgerCount = (
        db
          .prepare("select count(*) as n from usage_ledger where workspace_id = ? and ask_id = ?")
          .get(wsId, turn.askId) as { readonly n: number }
      ).n
      const auditActions = (
        db
          .prepare("select action, details_json from audit_event where workspace_id = ? and target_id in (?, ?)")
          .all(wsId, conv.id, turn.id) as { readonly action: string; readonly details_json: string }[]
      )
      return { convRows, askRows, idemLeak, jobEventLeak, ledgerCount, auditActions }
    })

    expect(postChecks.convRows).toBe(0)
    expect(postChecks.askRows).toBe(0)
    expect(postChecks.idemLeak).toBe(0)
    expect(postChecks.jobEventLeak).toBe(0)
    // Required non-content ledger & audit records MUST be retained
    expect(postChecks.ledgerCount).toBe(preLedger)
    expect(postChecks.auditActions.map((a) => a.action)).toEqual(
      expect.arrayContaining(["conversation.create", "conversation.turn.create", "conversation.delete"]),
    )
    for (const a of postChecks.auditActions) {
      expect(a.details_json).not.toContain(secretQuestion)
      expect(a.details_json).not.toContain(secretQuote)
    }
  })
})
