import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import {
  retrievePageSpans,
  summarizePinnedPageTextCoverage,
} from "../../../core/application/ask/page-evidence"
import {
  buildPinnedScopeAuth,
  EMPTY_STALE_PINNED_SCOPE,
  projectAnswerWithLiveAccessInDb,
  projectChatAnswerWithLiveAccessInDb,
  recheckAnswerBeforeReleaseInDb,
} from "../../../core/application/ask/release-recheck"
import {
  resolveSingleSpanHighlight,
  resolveSpanHighlightsForVerifiedDraft,
} from "../../../core/application/ask/span-geometry"
import type { ChatCapabilitiesView, ChatService, DispatchGateCheck } from "../../../core/application/chat/capability"
import { ConversationServiceError } from "../../../core/application/chat/errors"
import { appendConversationTurn } from "../../../core/application/chat/turn-admission"
import type { SqlDbLike, SqlWriterLike } from "../../../core/application/deletion/types"
import type { Principal } from "../../../core/application/local/principal"
import type { BlobStore } from "../../../core/application/ports/blob"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import type { Gateway } from "../../../core/application/ports/gateway"
import type { PageSpanCandidate, SearchIndex } from "../../../core/application/ports/search-index"
import { loadConfig } from "../../../core/config/load"
import type { ExhibitCard } from "../../../core/domain/answer/exhibits"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import type { ResolvedQuoteSpan, VerifiedDraft } from "../../../core/domain/answer/verifier"
import type { Id, IdGen, Prefix } from "../../../core/domain/ids"

const WS_ID = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">
const USR_ID = "usr_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"usr">
const DOC_ID = "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"doc">
const DV_ID = "dv_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"dv">
const DV_OTHER = "dv_01ARZ3NDEKTSV4RRFFQ69G5FA2" as Id<"dv">
const ASK_ID = "ask_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ask">

const USER_PRINCIPAL: Principal = {
  kind: "user",
  userId: USR_ID,
  workspaceId: WS_ID,
  role: "owner",
  via: "local",
}

const SCOPE: WorkspaceScope = {
  workspaceId: WS_ID,
  actor: { kind: "user", userId: USR_ID },
  requestId: "req-c6-unit",
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function makeBlobStore(entries: ReadonlyMap<string, Uint8Array>): BlobStore {
  return {
    put: () => Promise.reject(new Error("unused")),
    get: (_scope, ref) => {
      const data = entries.get(ref.sha256)
      return data ? Promise.resolve(bytesToStream(data)) : Promise.reject(new Error("missing blob"))
    },
    exists: (_scope, sha256) => Promise.resolve(entries.has(sha256)),
    deleteUnreferenced: () => Promise.resolve({ deleted: 0, kept: 0 }),
  }
}

function makeDb(handlers: {
  readonly get?: (sql: string, params: readonly unknown[]) => unknown
  readonly all?: (sql: string, params: readonly unknown[]) => unknown[]
}): SqlDbLike {
  let ops = 0
  return {
    prepare(sql: string) {
      return {
        run: () => ({ changes: 0 }),
        get: (...params: unknown[]) => handlers.get?.(sql, params),
        all: (...params: unknown[]) => handlers.all?.(sql, params) ?? [],
      }
    },
    exec: () => {
      ops += 1
    },
    pragma: () => ops,
  }
}

function makeWriter(db: SqlDbLike): SqlWriterLike {
  return {
    write: (fn) => Promise.resolve(fn(db)),
    unitOfWork: (fn) => fn(db),
    readOnly: (fn) => fn(db),
  }
}

function makeExhibitCard(overrides: Partial<ExhibitCard> = {}): ExhibitCard {
  return {
    itemId: "itm_1",
    itemVersionId: "itv_1",
    documentId: DOC_ID,
    documentVersionId: DV_ID,
    kind: "chart",
    title: "Inflation Chart",
    caption: "Figure 1",
    documentTitle: "Annual Report",
    publisher: "Central Bank",
    editionLabel: "2024",
    editionPeriod: "2024",
    pageNo: 2,
    bbox: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
    contentRevision: "rev_1",
    cropSha256: nodeHasher.sha256("crop-1"),
    cropUrl: "/v1/items/itm_1/crop?version=itv_1",
    copyPngUrl: "/v1/items/itm_1/export?format=png&view=crop&version=itv_1",
    citationUrl: "/v1/items/itm_1/citation?version=itv_1",
    sourceUrl: "/v1/items/itm_1/source?version=itv_1",
    pageUrl: `/v1/documents/${DOC_ID}/versions/${DV_ID}/pages/2`,
    pdfUrl: `/v1/documents/${DOC_ID}/versions/${DV_ID}/pdf#page=2`,
    citationText: "Inflation Chart",
    actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
    ...overrides,
  }
}

function makeReleasedAnswer(overrides: Partial<ReleasedAnswer> = {}): ReleasedAnswer {
  return {
    askId: ASK_ID,
    sentences: [
      { id: "f_1", text: "Here is what the extracted data shows.", refs: [], estimated: false },
      {
        id: "s_1",
        text: "CPI: 3.1%.",
        refs: [{ documentVersionId: DV_ID, itemVersionId: "itv_1", cellId: "c1" }],
        estimated: false,
      },
      {
        id: "q_1",
        text: '"Inflation eased." (Annual Report, p. 1).',
        refs: [],
        spanRefs: [
          {
            spanId: "pspn_1",
            documentId: DOC_ID,
            documentVersionId: DV_ID,
            documentTitle: "Annual Report",
            editionPeriod: "2024",
            pageNo: 1,
            textSha256: nodeHasher.sha256("page-1"),
            normStart: 0,
            normEnd: 16,
            origStart: 0,
            origEnd: 16,
            quote: "Inflation eased.",
          },
        ],
        estimated: false,
      },
    ],
    withheld: {
      count: 0,
      byReason: { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 },
    },
    coverage: { requested: ["CPI"], found: ["CPI"], missing: [], inaccessible: 0, excludedSuspect: [] },
    state: "answered",
    exhibits: [makeExhibitCard()],
    ...overrides,
  }
}

function makeCapView(overrides: Partial<ChatCapabilitiesView> = {}): ChatCapabilitiesView {
  return {
    ready: true,
    state: "ready",
    reason: "Ready",
    routeLocality: "local",
    proof: { planVerified: true, writeVerified: true, tableVersion: "tv1" },
    disclosure: {
      destinationKind: "local",
      destinationOrigin: "http://127.0.0.1:11434",
      destinationFingerprint: "fp_expected",
      privacyLevel: "local_only",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Local",
    },
    limits: {
      billable: false,
      turnLimitMicros: null,
      threadLimitMicros: null,
      estimatedMaxTurnMicros: 0,
      minAttemptMicros: null,
      remainingWorkspaceMicros: null,
      remainingPrincipalMicros: null,
    },
    caps: { maxModelCalls: 6, maxRetrievalRounds: 2, maxRetries: 2, timeoutMs: 30_000 },
    ...overrides,
  }
}

function makeStubIdGen(): IdGen {
  let n = 0
  return {
    next<P extends Prefix>(prefix: P): Id<P> {
      n += 1
      return `${prefix}_01ARZ3NDEKTSV4RRFFQ69G5${String(n).padStart(3, "0")}` as Id<P>
    },
  }
}

function makeTurnAdmissionDeps(params: {
  readonly cap: ChatCapabilitiesView
  readonly gateResult: DispatchGateCheck
}) {
  const dummyDb = makeDb({})
  const chat: ChatService = {
    getCapabilities: () => params.cap,
    resolveApprovedWriteSchema: () => "chat",
    verifyDispatchGate: () => params.gateResult,
  }
  const gateway: Gateway = {
    route: (req) => ({
      task: req.task,
      ruleId: "r1",
      rowVersion: "rv1",
      tableVersion: "tv1",
      model: "m1",
      fallbacks: [],
      provider: { order: ["Local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
      params: { temperature: 0, maxOutputTokens: 256 },
      costCeilingUsd: 0,
    }),
    call: () => Promise.reject(new Error("unused")),
  }
  return {
    config: loadConfig({}).config,
    writer: makeWriter(dummyDb),
    clock: { now: () => new Date("2026-12-31T00:00:00.000Z") },
    idGen: makeStubIdGen(),
    hasher: nodeHasher,
    gateway,
    chat,
    saveReplay: () => Promise.resolve(),
  }
}

function makeSpanCandidate(idx: number, overrides: Partial<PageSpanCandidate> = {}): PageSpanCandidate {
  return {
    spanId: `pspn_${String(idx)}`,
    documentId: DOC_ID,
    documentVersionId: DV_ID,
    pageNo: 1,
    spanIndex: idx,
    textSha256: nodeHasher.sha256("page-text"),
    normStart: 0,
    normEnd: 20,
    origStart: 0,
    origEnd: 20,
    offsetMap: [{ normOffset: 0, origOffset: 0, normLength: 20, origLength: 20 }],
    text: "Inflation eased well.",
    injectionSuspect: false,
    rank: idx,
    score: 1,
    ...overrides,
  }
}

const resolveVoid = () => Promise.resolve()
const emptyQuery = () => Promise.resolve({ candidates: [], nextCursor: null })

function makeFakeSearchIndex(overrides: Partial<SearchIndex> = {}): SearchIndex {
  return {
    info: {
      engine: "fake",
      namespace: "ns",
      corpusId: "crp_1",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
      capabilities: { text: true, vector: false, image: false, nativeHybrid: false },
    },
    ensure: resolveVoid,
    upsert: () => Promise.resolve({ written: 0 }),
    setVectors: resolveVoid,
    deleteDocs: () => Promise.resolve({ deleted: 0 }),
    queryText: emptyQuery,
    queryVector: emptyQuery,
    listDocIds: () => Promise.resolve({ ids: [], nextCursor: null }),
    stats: () => Promise.resolve({ docs: 0, vectors: 0, bytes: 0 }),
    drop: resolveVoid,
    ...overrides,
  }
}

describe("C6 turn-admission gate error mapping", () => {
  it("maps unavailable, budget_exhausted, and destination_changed errors with exact HTTP status codes", async () => {
    const reqBase = {
      principal: USER_PRINCIPAL,
      conversationId: "cnv_1",
      input: { question: "What happened?" },
      requestId: "req-1",
      source: "api" as const,
    }

    await expect(
      appendConversationTurn(
        makeTurnAdmissionDeps({
          cap: makeCapView({ ready: false, state: "budget_exhausted", reason: "No budget" }),
          gateResult: { ok: true, attemptMicros: 0, destinationFingerprint: "fp_expected" },
        }),
        reqBase,
      ),
    ).rejects.toMatchObject({ status: 429, code: "budget_exhausted" })

    await expect(
      appendConversationTurn(
        makeTurnAdmissionDeps({
          cap: makeCapView({ ready: false, state: "unavailable", reason: "Disabled" }),
          gateResult: { ok: true, attemptMicros: 0, destinationFingerprint: "fp_expected" },
        }),
        reqBase,
      ),
    ).rejects.toMatchObject({ status: 503, code: "capability_unavailable" })

    await expect(
      appendConversationTurn(
        makeTurnAdmissionDeps({
          cap: makeCapView(),
          gateResult: { ok: true, attemptMicros: 0, destinationFingerprint: "fp_expected" },
        }),
        { ...reqBase, input: { question: "What happened?", expectedDestinationFingerprint: "fp_old" } },
      ),
    ).rejects.toMatchObject({ status: 409, code: "conflict" })

    await expect(
      appendConversationTurn(
        makeTurnAdmissionDeps({
          cap: makeCapView(),
          gateResult: { ok: false, code: "budget_exhausted", reason: "Cap exceeded" },
        }),
        reqBase,
      ),
    ).rejects.toMatchObject({ status: 429, code: "budget_exhausted" })

    await expect(
      appendConversationTurn(
        makeTurnAdmissionDeps({
          cap: makeCapView(),
          gateResult: { ok: false, code: "destination_changed", reason: "Changed" },
        }),
        reqBase,
      ),
    ).rejects.toMatchObject({ status: 409, code: "conflict" })

    await expect(
      appendConversationTurn(
        makeTurnAdmissionDeps({
          cap: makeCapView(),
          gateResult: { ok: false, code: "missing_proof", reason: "Missing proof" },
        }),
        reqBase,
      ),
    ).rejects.toBeInstanceOf(ConversationServiceError)
  })
})

describe("C6 release-recheck live access projection and release filtering", () => {
  it("projects authorized Chat answers, redacts stale or drifted revisions, and handles standalone and pre-release rechecks", () => {
    const scopeAuth = buildPinnedScopeAuth({
      scopeStatus: "valid",
      sources: [
        { documentVersionId: DV_ID, contentRevision: "rev_1", status: "valid" },
        { documentVersionId: DV_OTHER, contentRevision: "rev_stale", status: "stale" },
      ],
    })
    expect(scopeAuth.allowedVersionIds.has(DV_ID)).toBe(true)
    expect(scopeAuth.allowedVersionIds.has(DV_OTHER)).toBe(false)

    let itemLive = true
    let spanLive = true
    const db = makeDb({
      get: (sql) => {
        if (sql.includes("from page p")) return spanLive ? { ok: 1 } : undefined
        return itemLive ? { ok: 1 } : undefined
      },
    })

    const answer = makeReleasedAnswer({ capReached: "budget" })
    const okProj = projectChatAnswerWithLiveAccessInDb(db, { workspaceId: WS_ID, answer, pinnedScope: scopeAuth })
    expect(okProj.sentences.every((s) => s.text !== null)).toBe(true)
    expect(okProj.exhibits).toHaveLength(1)

    const driftedExhibitAnswer = makeReleasedAnswer({
      capReached: "budget",
      exhibits: [makeExhibitCard({ contentRevision: "rev_changed" })],
    })
    const driftedProj = projectChatAnswerWithLiveAccessInDb(db, {
      workspaceId: WS_ID,
      answer: driftedExhibitAnswer,
      pinnedScope: scopeAuth,
    })
    expect(driftedProj.exhibits).toEqual([])
    expect(driftedProj.sentences[0].text).toBeNull()
    expect(driftedProj.sentences[0].inTrash).toBe(true)
    expect(driftedProj.coverage.inaccessible).toBeGreaterThanOrEqual(1)
    expect(driftedProj.capReached).toBe("budget")

    const staleProj = projectChatAnswerWithLiveAccessInDb(db, {
      workspaceId: WS_ID,
      answer,
      pinnedScope: EMPTY_STALE_PINNED_SCOPE,
    })
    expect(staleProj.sentences.every((s) => s.text === null)).toBe(true)

    itemLive = false
    const standaloneRedacted = projectAnswerWithLiveAccessInDb(db, WS_ID, answer)
    expect(standaloneRedacted.sentences[1].text).toBeNull()
    expect(standaloneRedacted.exhibits).toEqual([])

    itemLive = true
    spanLive = true
    expect(recheckAnswerBeforeReleaseInDb(db, WS_ID, answer)).toBe(answer)

    spanLive = false
    const partialRecheck = recheckAnswerBeforeReleaseInDb(db, WS_ID, answer)
    expect(partialRecheck.state).toBe("partial")
    expect(partialRecheck.withheld.byReason.source_deleted).toBe(1)

    itemLive = false
    const abstainedRecheck = recheckAnswerBeforeReleaseInDb(db, WS_ID, answer)
    expect(abstainedRecheck.state).toBe("abstained")
    expect(abstainedRecheck.exhibits).toEqual([])
  })
})

describe("C6 page-evidence retrieval, access redaction, and pinned page coverage summary", () => {
  it("handles empty scope, missing index, blank queries, AND/OR deduplication, restricted pages, and all coverage buckets", async () => {
    const emptyDb = makeDb({})
    expect(
      await retrievePageSpans(
        { writer: makeWriter(emptyDb) },
        USER_PRINCIPAL,
        { query: "inflation", requestId: "r1", allowedVersionIds: new Set() },
      ),
    ).toEqual([])

    expect(
      await retrievePageSpans(
        { writer: makeWriter(emptyDb), getSearchIndex: () => makeFakeSearchIndex() },
        USER_PRINCIPAL,
        { query: "inflation", requestId: "r1" },
      ),
    ).toEqual([])

    const sha = nodeHasher.sha256("page-text")
    const pageMetaDb = makeDb({
      all: (sql) =>
        sql.includes("from page p")
          ? [
              { document_version_id: DV_ID, page_no: 1, has_text: 1, text_sha256: sha, status: "ok" },
              { document_version_id: DV_ID, page_no: 2, has_text: 0, text_sha256: null, status: "blank" },
              { document_version_id: DV_ID, page_no: 3, has_text: 0, text_sha256: null, status: "ok" },
              { document_version_id: DV_ID, page_no: 4, has_text: 1, text_sha256: null, status: "ok" },
              { document_version_id: DV_ID, page_no: 5, has_text: 0, text_sha256: null, status: "failed" },
            ]
          : [],
      get: (_sql, params) => {
        const pageNo = params[2]
        if (pageNo === 1) {
          return { title: "Safe Report", edition_period: "2024", text_sha256: sha, status: "ok", has_restricted: 0 }
        }
        if (pageNo === 2) {
          return { title: "Restricted Report", edition_period: "2024", text_sha256: sha, status: "ok", has_restricted: 1 }
        }
        return { title: "Blank", edition_period: null, text_sha256: sha, status: "blank", has_restricted: 0 }
      },
    })

    const index = makeFakeSearchIndex({
      queryPageSpans: (q) => {
        if (q.operator === "AND") {
          return Promise.resolve({
            candidates: [
              makeSpanCandidate(1, { pageNo: 1 }),
              makeSpanCandidate(2, { pageNo: 2 }),
              makeSpanCandidate(3, { pageNo: 3 }),
              makeSpanCandidate(4, { documentVersionId: DV_OTHER }),
            ],
            nextCursor: null,
            totalExact: 4,
          })
        }
        return Promise.resolve({
          candidates: [makeSpanCandidate(1, { pageNo: 1 }), makeSpanCandidate(5, { pageNo: 1 })],
          nextCursor: null,
          totalExact: 2,
        })
      },
      listPageSpanVersions: () => Promise.resolve([{ documentVersionId: DV_ID, pageNo: 1, textSha256: sha, spanCount: 1 }]),
    })

    const deps = { writer: makeWriter(pageMetaDb), getSearchIndex: () => index }
    expect(await retrievePageSpans(deps, USER_PRINCIPAL, { query: "!!!", requestId: "r2" })).toEqual([])

    const spans = await retrievePageSpans(deps, USER_PRINCIPAL, {
      query: "inflation outlook",
      requestId: "r3",
      allowedVersionIds: new Set([DV_ID]),
    })
    expect(spans).toHaveLength(3)
    const restricted = spans.find((s) => s.pageNo === 2)
    expect(restricted).toMatchObject({ entitled: false, text: "", documentTitle: "", offsetMap: [] })

    expect(await summarizePinnedPageTextCoverage(deps, WS_ID, new Set())).toEqual({
      indexedPages: 0,
      blankPages: 0,
      scanNoTextPages: 0,
      missingTextPages: 0,
      failedImportPages: 0,
    })
    expect(await summarizePinnedPageTextCoverage(deps, WS_ID, new Set([DV_ID]))).toEqual({
      indexedPages: 1,
      blankPages: 1,
      scanNoTextPages: 1,
      missingTextPages: 1,
      failedImportPages: 1,
    })
  })
})

describe("C6 application span-geometry adapter fallbacks and page caching", () => {
  it("handles missing DB rows, missing blobs/pdf, extractPageWordLayout null, extractPageWordBoxes fallback, and pageCache", async () => {
    const rawText = "Core inflation eased."
    const textSha = nodeHasher.sha256(rawText)
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    const pdfSha = nodeHasher.sha256(pdfBytes)
    const span: ResolvedQuoteSpan = {
      spanId: "pspn_1",
      documentId: DOC_ID,
      documentVersionId: DV_ID,
      documentTitle: "Report",
      editionPeriod: "2024",
      pageNo: 1,
      textSha256: textSha,
      normStart: 0,
      normEnd: rawText.length,
      origStart: 0,
      origEnd: rawText.length,
      spanText: rawText,
      localNormStart: 0,
      localNormEnd: rawText.length,
      quote: rawText,
    }

    const rowData = {
      width_pt: 612,
      height_pt: 792,
      rotation: 0,
      text_sha256: textSha,
      text_size_bytes: rawText.length,
      text_mime: "text/plain",
      pdf_sha256: pdfSha,
      pdf_size_bytes: pdfBytes.length,
      pdf_mime: "application/pdf",
    }
    let hasRow = false
    const writer = makeWriter(makeDb({ get: () => (hasRow ? rowData : undefined) }))

    const missingRow = await resolveSingleSpanHighlight({ writer }, { workspaceId: WS_ID, scope: SCOPE, span })
    expect(missingRow).toMatchObject({ status: "quote_only", reason: "missing_word_boxes" })

    hasRow = true
    const noBlobs = await resolveSingleSpanHighlight({ writer }, { workspaceId: WS_ID, scope: SCOPE, span })
    expect(noBlobs).toMatchObject({ status: "quote_only", reason: "missing_word_boxes" })

    const emptyBlobs = makeBlobStore(new Map())
    const missingBlobFile = await resolveSingleSpanHighlight(
      { writer, blobs: emptyBlobs, pdf: {} },
      { workspaceId: WS_ID, scope: SCOPE, span },
    )
    expect(missingBlobFile).toMatchObject({ status: "quote_only", reason: "missing_word_boxes" })

    const blobs = makeBlobStore(
      new Map<string, Uint8Array>([
        [textSha, new TextEncoder().encode(rawText)],
        [pdfSha, pdfBytes],
      ]),
    )
    const nullLayout = await resolveSingleSpanHighlight(
      { writer, blobs, pdf: { extractPageWordLayout: () => Promise.resolve(null) } },
      { workspaceId: WS_ID, scope: SCOPE, span },
    )
    expect(nullLayout).toMatchObject({ status: "quote_only", reason: "missing_word_boxes" })

    const noExtractors = await resolveSingleSpanHighlight(
      { writer, blobs, pdf: {} },
      { workspaceId: WS_ID, scope: SCOPE, span },
    )
    expect(noExtractors).toMatchObject({ status: "quote_only", reason: "missing_word_boxes" })

    let extractCalls = 0
    const boxes = [
      { text: "Core", x: 0.1, y: 0.2, w: 0.08, h: 0.02 },
      { text: "inflation", x: 0.2, y: 0.2, w: 0.12, h: 0.02 },
      { text: "eased.", x: 0.34, y: 0.2, w: 0.09, h: 0.02 },
    ]
    const verified: VerifiedDraft = {
      sentences: [
        {
          sentence: { kind: "framing", sentenceId: "f_1", templateId: "intro.found" },
          verdict: { ok: true, estimated: false },
        },
        {
          sentence: {
            kind: "quote",
            sentenceId: "q_1",
            quote: rawText,
            spanRef: {
              spanId: span.spanId,
              documentVersionId: DV_ID,
              pageNo: 1,
              textSha256: textSha,
              normStart: 0,
              normEnd: rawText.length,
            },
          },
          verdict: { ok: true, estimated: false },
          resolvedSpan: span,
        },
        {
          sentence: {
            kind: "quote",
            sentenceId: "q_dup",
            quote: rawText,
            spanRef: {
              spanId: span.spanId,
              documentVersionId: DV_ID,
              pageNo: 1,
              textSha256: textSha,
              normStart: 0,
              normEnd: rawText.length,
            },
          },
          verdict: { ok: true, estimated: false },
          resolvedSpan: span,
        },
        {
          sentence: {
            kind: "quote",
            sentenceId: "q_second_same_page",
            quote: "Core inflation",
            spanRef: {
              spanId: "pspn_2",
              documentVersionId: DV_ID,
              pageNo: 1,
              textSha256: textSha,
              normStart: 0,
              normEnd: 14,
            },
          },
          verdict: { ok: true, estimated: false },
          resolvedSpan: { ...span, spanId: "pspn_2", normEnd: 14, localNormEnd: 14, quote: "Core inflation" },
        },
      ],
    }

    const highlights = await resolveSpanHighlightsForVerifiedDraft(
      {
        writer,
        blobs,
        pdf: {
          extractPageWordBoxes: () => {
            extractCalls += 1
            return Promise.resolve(boxes)
          },
        },
      },
      { workspaceId: WS_ID, scope: SCOPE, verified },
    )
    expect(highlights.size).toBe(2)
    expect(extractCalls).toBe(1)
    expect(highlights.get(`pspn_1|0:${String(rawText.length)}`)?.status).toBe("mapped")
    expect(highlights.get("pspn_2|0:14")?.status).toBe("mapped")
  })
})
