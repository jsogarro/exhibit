import sharp from "sharp"
import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeLocalAnswerRules } from "./helpers"

const NOW = "2027-01-01T12:00:00.000Z"

interface CoverageView {
  readonly requested: readonly string[]
  readonly found: readonly string[]
  readonly missing: readonly string[]
  readonly inaccessible: number
  readonly excludedSuspect: readonly string[]
}

interface AskHistoryView {
  readonly id: string
  readonly answer: {
    readonly sentences: readonly { readonly id: string; readonly text: string | null; readonly inTrash?: true }[]
    readonly coverage: CoverageView
  } | null
}

interface ConvHistoryView {
  readonly scopeStatus: string
  readonly sources: readonly { readonly status: string }[]
  readonly turns: readonly {
    readonly askId: string
    readonly exhibits: readonly { readonly itemVersionId: string }[]
    readonly coverage: CoverageView | null
    readonly answer: {
      readonly sentences: readonly {
        readonly id: string
        readonly text: string | null
        readonly inTrash?: true
        readonly spanRefs?: readonly { readonly quote: string; readonly highlight?: unknown }[]
      }[]
      readonly coverage: CoverageView
      readonly clarification?: { readonly prompt: string; readonly candidates: readonly string[] }
      readonly exhibits?: readonly { readonly itemVersionId: string }[]
      readonly exhibitCoverage?: unknown
    } | null
  }[]
}

async function seedFixtureBlobs(
  h: Awaited<ReturnType<typeof createChatHarness>>,
  docId: Id<"doc">,
  page1Text: string,
) {
  const wsId = h.principal.workspaceId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "c4-pin-seed" }
  const pngBytes = new Uint8Array(
    await sharp({ create: { width: 12, height: 12, channels: 4, background: { r: 20, g: 60, b: 120, alpha: 1 } } }).png().toBuffer(),
  )
  const pdf1 = new TextEncoder().encode("%PDF-1.4\n%v1\n%%EOF\n")
  const pdf2 = new TextEncoder().encode("%PDF-1.4\n%v2-superseded\n%%EOF\n")
  const lease = await h.container.leases.acquire("blobs", `c4-pin-${docId}`, 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  try {
    const pdfSha = (await h.container.blobs.put(scope, lease, pdf1, { mime: "application/pdf", maxBytes: 1024 * 1024 })).sha256
    const pdfShaV2 = (await h.container.blobs.put(scope, lease, pdf2, { mime: "application/pdf", maxBytes: 1024 * 1024 })).sha256
    const textSha = (await h.container.blobs.put(scope, lease, new TextEncoder().encode(page1Text), { mime: "text/plain", maxBytes: 1024 * 1024 })).sha256
    const cropSha = (await h.container.blobs.put(scope, lease, pngBytes, { mime: "image/png", maxBytes: 1024 * 1024 })).sha256
    return { pdfSha, pdfShaV2, textSha, cropSha, pdf1Size: pdf1.byteLength, pdf2Size: pdf2.byteLength }
  } finally {
    await h.container.leases.release("blobs", `c4-pin-${docId}`, lease.epoch)
  }
}

async function seedPublishedFixture(h: Awaited<ReturnType<typeof createChatHarness>>) {
  const wsId = h.principal.workspaceId
  const srcId = h.container.idGen.next("src")
  const docId = h.container.idGen.next("doc")
  const dvId = h.container.idGen.next("dv")
  const itemId = h.container.idGen.next("itm")
  const itemVersionId = h.container.idGen.next("itv")
  const page1Text = "Shelter inflation fell to 2.4% in 2025."
  const blobs = await seedFixtureBlobs(h, docId, page1Text)

  await h.writer.write((db) => {
    const seq = (db.prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?").get(wsId) as { readonly s: number }).s
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Seed', '{}', ?)").run(wsId, srcId, NOW)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'shelter-2025.pdf', 'Shelter Report 2025', ?)").run(wsId, docId, srcId, NOW)
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, extractor_fingerprint, created_at, published_at)
       values (?, ?, ?, 1, ?, ?, 1, 'published', ?, 'ext-v1', ?, ?)`,
    ).run(wsId, dvId, docId, blobs.pdfSha, blobs.pdf1Size, seq, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, text_sha256, status) values (?, ?, 1, 612, 792, 0, 1, ?, 'ok')").run(wsId, dvId, blobs.textSha)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, NOW)
    db.prepare(
      `insert into item_version (
         workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
         title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h,
         crop_sha256, crop_is_page_fallback, search_text, flags_json, extraction_method,
         extraction_status, confidence, provenance_badge, injection_suspect, acl_scope, status, created_at
       ) values (?, ?, ?, ?, 1, 1, 'chart', 'Shelter Chart', 1, 'Figure 1', 'Shelter chart', 0.1, 0.1, 0.8, 0.4, ?, 0, 'Shelter CPI chart', '{}', 'vlm', 'figures_only', 'high', 'unresolved', 0, 'workspace', 'live', ?)`,
    ).run(wsId, itemVersionId, itemId, dvId, blobs.cropSha, NOW)
  })
  await h.container.services.index?.indexKeywordForVersion(
    { workspaceId: wsId, actor: { kind: "system", component: "test" }, requestId: `idx-${dvId}` },
    dvId,
  )
  const span = chunkPageTextSpans({
    hasher: h.container.hasher, workspaceId: wsId, corpusId: "crp_1",
    documentId: docId, documentVersionId: dvId, pageNo: 1, textSha256: blobs.textSha, rawText: page1Text,
  })[0]
  return { docId, dvId, itemId, itemVersionId, ...blobs, page1Text, span }
}

async function enrichStoredAnswer(
  h: Awaited<ReturnType<typeof createChatHarness>>,
  askId: string,
  refs: { readonly dvId: Id<"dv">; readonly itemVersionId: Id<"itv"> },
): Promise<void> {
  await h.writer.write((db) => {
    const row = db
      .prepare("select released_json from ask where workspace_id = ? and id = ?")
      .get(h.principal.workspaceId, askId) as { readonly released_json: string | null } | undefined
    if (!row?.released_json) throw new Error(`Expected non-null released_json for ask ${askId}`)
    const parsed = JSON.parse(row.released_json) as ReleasedAnswer
    const enriched: ReleasedAnswer = {
      ...parsed,
      sentences: [
        ...parsed.sentences,
        { id: "n1", text: "Shelter CPI, 2025: 2.4%.", refs: [{ documentVersionId: refs.dvId, itemVersionId: refs.itemVersionId, cellId: `${refs.itemVersionId}.r1c1` }], estimated: false },
        { id: "c1", text: "Found: Shelter CPI 2025.", refs: [], estimated: false },
      ],
      coverage: { requested: ["Shelter CPI 2025"], found: ["Shelter CPI 2025"], missing: ["Core CPI 2025"], inaccessible: 0, excludedSuspect: [refs.itemVersionId] },
      clarification: { reason: "ambiguous_series", prompt: "Which series did you mean: Shelter CPI or Rent CPI?", candidates: ["Shelter CPI", "Rent CPI"], source: "scope_ambiguity" },
    }
    db.prepare("update ask set released_json = ?, coverage_json = ? where workspace_id = ? and id = ?").run(
      JSON.stringify(enriched), JSON.stringify(enriched.coverage), h.principal.workspaceId, askId,
    )
  })
}

async function readBothHistoryPaths(h: Awaited<ReturnType<typeof createChatHarness>>, convId: string, askId: string) {
  const conv = (await (await h.callApi("GET", `/v1/conversations/${convId}`)).json()) as ConvHistoryView
  const askGet = (await (await h.callApi("GET", `/v1/asks/${askId}`)).json()) as AskHistoryView
  const askListBody = (await (await h.callApi("GET", "/v1/asks?limit=24")).json()) as { readonly data: readonly AskHistoryView[] }
  return { conv, askGet, askList: askListBody.data.find((a) => a.id === askId) }
}

function assertAllRedactedOnBothPaths(views: Awaited<ReturnType<typeof readBothHistoryPaths>>): void {
  const turn = views.conv.turns[0]
  expect(turn.exhibits).toEqual([])
  expect(turn.answer?.exhibits).toEqual([])
  expect(turn.answer?.clarification).toBeUndefined()
  expect(turn.answer?.exhibitCoverage).toBeUndefined()
  for (const s of turn.answer?.sentences ?? []) {
    expect(s.text).toBeNull()
    expect(s.inTrash).toBe(true)
    for (const sr of s.spanRefs ?? []) {
      expect(sr.quote).toBe("")
      expect(sr.highlight).toBeUndefined()
    }
  }
  for (const cov of [turn.coverage, turn.answer?.coverage, views.askGet.answer?.coverage, views.askList?.answer?.coverage]) {
    expect(cov).toBeDefined()
    expect(cov?.found).toEqual([])
    expect(cov?.missing).toEqual([])
    expect(cov?.requested).toEqual([])
    expect(cov?.excludedSuspect).toEqual([])
    expect(cov?.inaccessible).toBeGreaterThanOrEqual(1)
  }
  for (const askView of [views.askGet, views.askList]) {
    expect(askView?.answer?.sentences.length).toBeGreaterThan(0)
    for (const s of askView?.answer?.sentences ?? []) {
      expect(s.text).toBeNull()
      expect(s.inTrash).toBe(true)
    }
  }
}

async function createCompletedTurn(
  h: Awaited<ReturnType<typeof createChatHarness>>,
  seeded: Awaited<ReturnType<typeof seedPublishedFixture>>,
  refItemVersionId: Id<"itv">,
) {
  const conv = (await (await h.callApi("POST", "/v1/conversations", {
    body: { sources: [{ documentId: seeded.docId, documentVersionId: seeded.dvId }] },
  })).json()) as { readonly id: string }
  const turn = (await (await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
    body: { question: "What happened to Shelter inflation? Show chart." },
  })).json()) as { readonly askId: string }
  await drainWorkerJobs(h.container)
  await enrichStoredAnswer(h, turn.askId, { dvId: seeded.dvId, itemVersionId: refItemVersionId })
  return { convId: conv.id, askId: turn.askId }
}

describe("C4 history projection fail-closed pinned revision and live ref rechecks", () => {
  it("fails closed on both /v1/conversations and /v1/asks for missing/mismatched item refs, changed-in-place, superseded, and missing pinned editions", async (ctx) => {
    let draftPayload: Record<string, unknown> = { sentences: [] }
    const transport = createFakeGatewayTransport((req) =>
      req.task === "answer.plan" ? modelOutcome({ requested: [], nextQuery: null }) : modelOutcome(draftPayload),
    )
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const seeded = await seedPublishedFixture(h)
    draftPayload = {
      sentences: [{
        kind: "quote", sentenceId: "q1", quote: seeded.page1Text,
        spanRef: { spanId: seeded.span.spanId, documentVersionId: seeded.dvId, pageNo: 1, textSha256: seeded.textSha, normStart: seeded.span.normStart, normEnd: seeded.span.normEnd },
      }],
      exhibits: [{ itemVersionId: seeded.itemVersionId, documentVersionId: seeded.dvId, kind: "chart" }],
      requestedExhibitTypes: ["chart"],
    }

    const main = await createCompletedTurn(h, seeded, seeded.itemVersionId)
    const baseline = await readBothHistoryPaths(h, main.convId, main.askId)
    expect(baseline.conv.scopeStatus).toBe("valid")
    expect(baseline.conv.turns[0].answer).not.toBeNull()
    expect(baseline.conv.turns[0].exhibits).toHaveLength(1)
    expect(baseline.conv.turns[0].answer?.clarification?.candidates).toEqual(["Shelter CPI", "Rent CPI"])
    expect(baseline.conv.turns[0].coverage?.found).toEqual(["Shelter CPI 2025"])
    expect(baseline.askGet.answer?.sentences.find((s) => s.id === "n1")?.text).toContain("2.4%")
    expect(baseline.askList?.answer?.coverage.found).toEqual(["Shelter CPI 2025"])

    // 1. Missing item_version on valid published edition must fail closed (no synthetic standalone exception for Chat)
    const missing = await createCompletedTurn(h, seeded, "itv_MISSING_999" as Id<"itv">)
    const missingViews = await readBothHistoryPaths(h, missing.convId, missing.askId)
    expect(missingViews.conv.turns[0].answer?.sentences.find((s) => s.id === "n1")?.text).toBeNull()
    expect(missingViews.conv.turns[0].answer?.sentences.find((s) => s.id === "n1")?.inTrash).toBe(true)
    expect(missingViews.conv.turns[0].answer?.sentences.find((s) => s.id === "c1")?.text).toBeNull()
    expect(missingViews.conv.turns[0].answer?.clarification).toBeUndefined()
    expect(missingViews.conv.turns[0].coverage?.found).toEqual([])
    expect(missingViews.askGet.answer?.sentences.find((s) => s.id === "n1")?.text).toBeNull()
    expect(missingViews.askList?.answer?.sentences.find((s) => s.id === "n1")?.text).toBeNull()
    expect(missingViews.askGet.answer?.coverage.found).toEqual([])

    // 2. Changed-in-place pinned edition (extractor_fingerprint mutated) fails closed, then restores when reverted
    await h.writer.write((db) => {
      db.prepare("update document_version set extractor_fingerprint = 'ext-v2' where workspace_id = ? and id = ?").run(h.principal.workspaceId, seeded.dvId)
    })
    const changedViews = await readBothHistoryPaths(h, main.convId, main.askId)
    expect(changedViews.conv.scopeStatus).toBe("stale")
    expect(changedViews.conv.sources[0]?.status).toBe("changed")
    assertAllRedactedOnBothPaths(changedViews)

    await h.writer.write((db) => {
      db.prepare("update document_version set extractor_fingerprint = 'ext-v1' where workspace_id = ? and id = ?").run(h.principal.workspaceId, seeded.dvId)
    })
    const restoredAfterChange = await readBothHistoryPaths(h, main.convId, main.askId)
    expect(restoredAfterChange.conv.scopeStatus).toBe("valid")
    expect(restoredAfterChange.conv.turns[0].exhibits).toHaveLength(1)

    // 3. Superseded pinned edition (dv1 superseded by dv2 with distinct PDF blob) fails closed on both paths
    const dv2 = h.container.idGen.next("dv")
    await h.writer.write((db) => {
      const wsId = h.principal.workspaceId
      const seq = (db.prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?").get(wsId) as { readonly s: number }).s
      db.prepare("update document_version set state = 'superseded', superseded_at = ? where workspace_id = ? and id = ?").run(NOW, wsId, seeded.dvId)
      db.prepare("update item_version set status = 'superseded' where workspace_id = ? and id = ?").run(wsId, seeded.itemVersionId)
      db.prepare(
        `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, extractor_fingerprint, created_at, published_at)
         values (?, ?, ?, 2, ?, ?, 1, 'published', ?, 'ext-v1', ?, ?)`,
      ).run(wsId, dv2, seeded.docId, seeded.pdfShaV2, seeded.pdf2Size, seq, NOW, NOW)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv2, wsId, seeded.docId)
    })
    const supersededViews = await readBothHistoryPaths(h, main.convId, main.askId)
    expect(supersededViews.conv.scopeStatus).toBe("stale")
    expect(supersededViews.conv.sources[0]?.status).toBe("superseded")
    assertAllRedactedOnBothPaths(supersededViews)

    // 4. Missing pinned source fails closed on both paths
    await h.writer.write((db) => {
      db.prepare("delete from conversation_source where workspace_id = ? and conversation_id = ?").run(h.principal.workspaceId, main.convId)
    })
    const missingSourceViews = await readBothHistoryPaths(h, main.convId, main.askId)
    expect(missingSourceViews.conv.scopeStatus).toBe("stale")
    assertAllRedactedOnBothPaths(missingSourceViews)
  })
})
