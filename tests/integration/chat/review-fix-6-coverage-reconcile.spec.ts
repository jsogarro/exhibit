import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { recheckAnswerBeforeReleaseInDb } from "../../../core/application/ask/release-recheck"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}
const NOW = "2027-01-01T12:00:00.000Z"

function seedProseReport(
  db: SqlDbLike,
  params: {
    readonly wsId: Id<"ws">
    readonly srcId: Id<"src">
    readonly docId: Id<"doc">
    readonly dvId: Id<"dv">
    readonly textSha: string
    readonly textBytes: number
  },
): void {
  const pdfSha = "7".repeat(64)
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?), (?, ?, ?, 'text/plain', ?, ?)",
  ).run(params.wsId, pdfSha, pdfSha, NOW, params.wsId, params.textSha, params.textBytes, params.textSha, NOW)
  db.prepare(
    "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)",
  ).run(params.wsId, params.srcId, NOW)
  db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'macro-2025.pdf', 'Macro Review', ?)").run(
    params.wsId,
    params.docId,
    params.srcId,
    NOW,
  )
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
     values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)`,
  ).run(params.wsId, params.dvId, params.docId, pdfSha, NOW, NOW)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(params.dvId, params.wsId, params.docId)
  db.prepare(
    "insert into page (workspace_id, document_version_id, page_no, has_text, text_sha256, status) values (?, ?, 1, 1, ?, 'ok')",
  ).run(params.wsId, params.dvId, params.textSha)
}

interface SpanRefFixture {
  readonly spanId: string
  readonly documentVersionId: string
  readonly pageNo: number
  readonly textSha256: string
  readonly normStart: number
  readonly normEnd: number
}

describe("Review fix 6: coverage reconciliation with verified, authorized, entity+period supporting quotes", () => {
  it("reconciles coverage and coverage sentences for verified prose quotes, preserves real gaps, and rejects wrong-entity/wrong-period/unverified/revoked quotes", async (ctx) => {
    const pageText =
      "Core inflation eased sharply in 2025 due to lower energy costs. Core inflation remained elevated in 2024."
    const q2025 = "Core inflation eased sharply in 2025 due to lower energy costs."
    const q2024 = "Core inflation remained elevated in 2024."

    const refs: {
      span2025?: SpanRefFixture
      span2024?: SpanRefFixture
      mode: "full" | "mixed" | "wrong_entity" | "wrong_period" | "unverified"
    } = { mode: "full" }

    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        if (refs.mode === "mixed") {
          return modelOutcome({
            requested: [
              { entity: "Core inflation", period: "2025" },
              { entity: "Unemployment", period: "2025" },
            ],
            nextQuery: null,
          })
        }
        if (refs.mode === "wrong_entity") {
          return modelOutcome({ requested: [{ entity: "Unemployment", period: "2025" }], nextQuery: null })
        }
        return modelOutcome({ requested: [{ entity: "Core inflation", period: "2025" }], nextQuery: null })
      }
      if (!refs.span2025 || !refs.span2024) throw new Error("Expected span refs initialized")
      if (refs.mode === "full") {
        return modelOutcome({
          sentences: [
            { kind: "quote", sentenceId: "s1", quote: q2025, spanRef: refs.span2025 },
            {
              kind: "coverage",
              sentenceId: "s2",
              requested: ["Core inflation 2025"],
              found: [],
              missing: ["Core inflation 2025"],
              inaccessible: 0,
            },
          ],
        })
      }
      if (refs.mode === "mixed") {
        return modelOutcome({
          sentences: [
            { kind: "quote", sentenceId: "s1", quote: q2025, spanRef: refs.span2025 },
            {
              kind: "coverage",
              sentenceId: "s2",
              requested: ["Core inflation 2025", "Unemployment 2025"],
              found: [],
              missing: ["Core inflation 2025", "Unemployment 2025"],
              inaccessible: 0,
            },
          ],
        })
      }
      if (refs.mode === "wrong_entity") {
        return modelOutcome({
          sentences: [{ kind: "quote", sentenceId: "s1", quote: q2025, spanRef: refs.span2025 }],
        })
      }
      if (refs.mode === "wrong_period") {
        return modelOutcome({
          sentences: [{ kind: "quote", sentenceId: "s1", quote: q2024, spanRef: refs.span2024 }],
        })
      }
      return modelOutcome({
        sentences: [{ kind: "quote", sentenceId: "s1", quote: "Fabricated core inflation claim in 2025.", spanRef: refs.span2025 }],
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
    const textSha = h.container.hasher.sha256(pageText)

    await h.writer.write((db) => {
      seedProseReport(db, { wsId, srcId, docId, dvId, textSha, textBytes: Buffer.byteLength(pageText) })
    })
    const built = chunkPageTextSpans({
      hasher: h.container.hasher,
      workspaceId: wsId,
      corpusId: h.container.searchIndex.info.corpusId,
      documentId: docId,
      documentVersionId: dvId,
      pageNo: 1,
      textSha256: textSha,
      rawText: pageText,
    })
    const span = built[0]
    if (!span) throw new Error("Expected page span")
    await h.container.searchIndex.ensure()
    await h.container.searchIndex.upsertPageSpans?.(built)

    const idx2025 = span.text.indexOf(q2025)
    const idx2024 = span.text.indexOf(q2024)
    refs.span2025 = {
      spanId: span.spanId,
      documentVersionId: dvId,
      pageNo: 1,
      textSha256: textSha,
      normStart: span.normStart + idx2025,
      normEnd: span.normStart + idx2025 + q2025.length,
    }
    refs.span2024 = {
      spanId: span.spanId,
      documentVersionId: dvId,
      pageNo: 1,
      textSha256: textSha,
      normStart: span.normStart + idx2024,
      normEnd: span.normStart + idx2024 + q2024.length,
    }

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })).json()) as { readonly id: Id<"cnv"> }

    // 1. Positive: verified quote reconciles Core inflation 2025 in state, coverage, coverage sentence, conversation history, and ask GET
    refs.mode = "full"
    const t1 = (await (await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to Core inflation in 2025?" },
    })).json()) as { readonly id: string; readonly askId: string }
    await drainWorkerJobs(h.container)

    const detail1 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly id: string; readonly state: string; readonly coverage: ReleasedAnswer["coverage"] | null; readonly answer: ReleasedAnswer | null }[]
    }
    const turn1 = detail1.turns[0]
    expect(turn1?.state).toBe("completed")
    expect(turn1?.coverage).toMatchObject({ requested: ["Core inflation 2025"], found: ["Core inflation 2025"], missing: [] })
    expect(turn1?.answer?.coverage).toMatchObject({ requested: ["Core inflation 2025"], found: ["Core inflation 2025"], missing: [] })
    const covSentence1 = turn1?.answer?.sentences.find((s) => s.id === "s2")
    expect(covSentence1?.text).toContain("Found: Core inflation 2025.")
    expect(covSentence1?.text).not.toContain("Not found")

    const askGet1 = (await (await h.callApi("GET", `/v1/asks/${t1.askId}`)).json()) as { readonly answer: ReleasedAnswer | null }
    expect(askGet1.answer?.coverage).toMatchObject({ found: ["Core inflation 2025"], missing: [] })

    // 2. Positive + real gap preserved: Core inflation 2025 reconciled, Unemployment 2025 stays missing
    refs.mode = "mixed"
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to Core inflation and Unemployment in 2025?" },
    })
    await drainWorkerJobs(h.container)
    const detail2 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(detail2.turns[1]?.state).toBe("partial")
    expect(detail2.turns[1]?.answer?.coverage).toMatchObject({
      found: ["Core inflation 2025"],
      missing: ["Unemployment 2025"],
    })
    expect(detail2.turns[1]?.answer?.sentences.find((s) => s.id === "s2")?.text).toBe(
      "Found: Core inflation 2025. Not found in the available sources: Unemployment 2025.",
    )

    // 3. Negative — wrong entity: quote about Core inflation does NOT reconcile Unemployment 2025
    refs.mode = "wrong_entity"
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to Unemployment in 2025?" },
    })
    await drainWorkerJobs(h.container)
    const detail3 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(detail3.turns[2]?.state).toBe("partial")
    expect(detail3.turns[2]?.answer?.coverage).toMatchObject({ found: [], missing: ["Unemployment 2025"] })

    // 4. Negative — wrong period: 2024 quote does NOT reconcile Core inflation 2025
    refs.mode = "wrong_period"
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to Core inflation in 2025?" },
    })
    await drainWorkerJobs(h.container)
    const detail4 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(detail4.turns[3]?.answer?.coverage).toMatchObject({ found: [], missing: ["Core inflation 2025"] })

    // 5. Negative — unverified/withheld quote does NOT reconcile Core inflation 2025
    refs.mode = "unverified"
    await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What happened to Core inflation in 2025?" },
    })
    await drainWorkerJobs(h.container)
    const detail5 = (await (await h.callApi("GET", `/v1/conversations/${cnv.id}`)).json()) as {
      readonly turns: readonly { readonly state: string; readonly answer: ReleasedAnswer | null }[]
    }
    expect(detail5.turns[4]?.state).toBe("abstained")
    expect(detail5.turns[4]?.answer?.coverage).toMatchObject({ found: [], missing: ["Core inflation 2025"] })

    // 6. Negative — if quote loses authorization before release recheck, coverage reverts to missing (no contradiction)
    const releasedBeforeRevoke = turn1?.answer
    if (!releasedBeforeRevoke) throw new Error("Expected released answer from turn 1")
    await h.writer.write((db) => {
      db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(NOW, wsId, docId)
    })
    const rechecked = h.writer.readOnly((db) => recheckAnswerBeforeReleaseInDb(db, wsId, releasedBeforeRevoke))
    expect(rechecked.state).toBe("abstained")
    expect(rechecked.coverage.found).toEqual([])
    expect(rechecked.coverage.missing).toEqual(["Core inflation 2025"])
    const recheckedCovText = rechecked.sentences.find((s) => s.id === "s2")?.text ?? ""
    expect(recheckedCovText).not.toContain("Found: Core inflation 2025.")
  })
})
