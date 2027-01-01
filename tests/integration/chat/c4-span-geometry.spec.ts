import { describe, expect, it } from "vitest"

import { createPopplerPdfProcessor } from "../../../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "../../../core/adapters/pdf-poppler/sandbox"
import { resolveSpanHighlightsForVerifiedDraft } from "../../../core/application/ask/span-geometry"
import type { EvidencePageSpan, EvidencePack } from "../../../core/domain/answer/binding"
import { ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { verifyDraft } from "../../../core/domain/answer/verifier"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import { requirePoppler } from "../../helpers/require-poppler"
import { createChatHarness, makeLocalAnswerRules } from "./helpers"

function buildTwoLineAndRotatedPdf(): Uint8Array {
  const page1Stream = [
    "BT /F1 12 Tf 72 720 Td (Overview section: Core inflation eased after energy fell.) Tj ET",
    "BT /F1 12 Tf 72 220 Td (Outlook section: Core inflation eased during late 2025.) Tj ET",
  ].join("\n")
  const page2Stream = "BT /F1 12 Tf 72 500 Td (Rotated commentary on services inflation in 2025.) Tj ET"

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [6 0 R 7 0 R] /Count 2 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${String(page1Stream.length)} >>\nstream\n${page1Stream}\nendstream`,
    `<< /Length ${String(page2Stream.length)} >>\nstream\n${page2Stream}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 90 /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
  ]
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "latin1")]
  const offsets: number[] = [0]
  let cursor = chunks[0].byteLength
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor)
    const buf = Buffer.from(`${String(i + 1)} 0 obj\n${objects[i]}\nendobj\n`, "latin1")
    chunks.push(buf)
    cursor += buf.byteLength
  }
  const xref = [
    "xref",
    `0 ${String(objects.length + 1)}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${String(objects.length + 1)} /Root 1 0 R >>`,
    "startxref",
    String(cursor),
    "%%EOF\n",
  ].join("\n")
  chunks.push(Buffer.from(xref, "latin1"))
  return new Uint8Array(Buffer.concat(chunks))
}

describe("C4 sandboxed Poppler word-box geometry mapping", () => {
  it("highlights only the exact repeated occurrence via extractPageWordBoxesSandboxed and validates rotated pages", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker" },
    })

    const wsId = h.principal.workspaceId
    const now = h.container.clock.now().toISOString()
    const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "c4-geom-seed" }
    const pdfBytes = buildTwoLineAndRotatedPdf()

    const page1Text = "Overview section: Core inflation eased after energy fell.\n\nOutlook section: Core inflation eased during late 2025.\n"
    const page2Text = "Rotated commentary on services inflation in 2025.\n"

    const lease = await h.container.leases.acquire("blobs", "c4-geom:1", 60_000)
    if (!lease) throw new Error("Expected blobs lease")
    let pdfSha = ""
    let p1Sha = ""
    let p2Sha = ""
    try {
      pdfSha = (await h.container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 5 * 1024 * 1024 })).sha256
      p1Sha = (await h.container.blobs.put(scope, lease, new TextEncoder().encode(page1Text), { mime: "text/plain", maxBytes: 1024 * 1024 })).sha256
      p2Sha = (await h.container.blobs.put(scope, lease, new TextEncoder().encode(page2Text), { mime: "text/plain", maxBytes: 1024 * 1024 })).sha256
    } finally {
      await h.container.leases.release("blobs", "c4-geom:1", lease.epoch)
    }

    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    await h.writer.write((db) => {
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Geom', '{}', ?)").run(wsId, srcId, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'geom.pdf', 'Geometry Report', ?)").run(wsId, docId, srcId, now)
      db.prepare(
        `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
         values (?, ?, ?, 1, ?, ?, 2, 'published', 1, ?, ?)`,
      ).run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now, now)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
      db.prepare(
        `insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, text_sha256, status)
         values (?, ?, 1, 612, 792, 0, 1, ?, 'ok')`,
      ).run(wsId, dvId, p1Sha)
      db.prepare(
        `insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, text_sha256, status)
         values (?, ?, 2, 792, 612, 90, 1, ?, 'ok')`,
      ).run(wsId, dvId, p2Sha)
    })

    const built1 = chunkPageTextSpans({
      hasher: h.container.hasher,
      workspaceId: wsId,
      corpusId: "crp_1",
      documentId: docId,
      documentVersionId: dvId,
      pageNo: 1,
      textSha256: p1Sha,
      rawText: page1Text,
    })[0]
    const built2 = chunkPageTextSpans({
      hasher: h.container.hasher,
      workspaceId: wsId,
      corpusId: "crp_1",
      documentId: docId,
      documentVersionId: dvId,
      pageNo: 2,
      textSha256: p2Sha,
      rawText: page2Text,
    })[0]

    const toEvidence = (b: typeof built1): EvidencePageSpan => ({
      spanId: b.spanId,
      documentId: b.documentId,
      documentVersionId: b.documentVersionId,
      documentTitle: "Geometry Report",
      editionPeriod: "2025",
      pageNo: b.pageNo,
      spanIndex: b.spanIndex,
      textSha256: b.textSha256,
      normStart: b.normStart,
      normEnd: b.normEnd,
      origStart: b.origStart,
      origEnd: b.origEnd,
      offsetMap: b.offsetMap,
      text: b.text,
      entitled: true,
      suspect: false,
      sourceDeleted: false,
    })

    const phrase = "Core inflation eased"
    const firstPos = built1.text.indexOf(phrase)
    const secondPos = built1.text.indexOf(phrase, firstPos + 1)
    const rotQuote = "Rotated commentary on services inflation in 2025."
    const rotPos = built2.text.indexOf(rotQuote)

    const pack: EvidencePack = {
      items: [],
      pageSpans: [toEvidence(built1), toEvidence(built2)],
      coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
    }
    const draft = ChatAnswerDraftSchema.parse({
      sentences: [
        {
          kind: "quote",
          sentenceId: "q_first",
          quote: phrase,
          spanRef: {
            spanId: built1.spanId,
            documentVersionId: dvId,
            pageNo: 1,
            textSha256: p1Sha,
            normStart: built1.normStart + firstPos,
            normEnd: built1.normStart + firstPos + phrase.length,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_second",
          quote: phrase,
          spanRef: {
            spanId: built1.spanId,
            documentVersionId: dvId,
            pageNo: 1,
            textSha256: p1Sha,
            normStart: built1.normStart + secondPos,
            normEnd: built1.normStart + secondPos + phrase.length,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_rotated",
          quote: rotQuote,
          spanRef: {
            spanId: built2.spanId,
            documentVersionId: dvId,
            pageNo: 2,
            textSha256: p2Sha,
            normStart: built2.normStart + rotPos,
            normEnd: built2.normStart + rotPos + rotQuote.length,
          },
        },
      ],
    })

    const pdf = createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: h.container.config.CS_PARSER_SANDBOX }) })
    const verified = verifyDraft(draft, pack, { interpolatedEligible: false })
    const highlights = await resolveSpanHighlightsForVerifiedDraft(
      { writer: h.writer, blobs: h.container.blobs, pdf },
      { workspaceId: wsId, scope, verified },
    )

    const firstKey = `${built1.spanId}|${String(built1.normStart + firstPos)}:${String(built1.normStart + firstPos + phrase.length)}`
    const secondKey = `${built1.spanId}|${String(built1.normStart + secondPos)}:${String(built1.normStart + secondPos + phrase.length)}`
    const rotKey = `${built2.spanId}|${String(built2.normStart + rotPos)}:${String(built2.normStart + rotPos + rotQuote.length)}`

    const h1 = highlights.get(firstKey)
    const h2 = highlights.get(secondKey)
    const hRot = highlights.get(rotKey)

    expect(h1?.status).toBe("mapped")
    expect(h2?.status).toBe("mapped")
    expect(h1?.boxes[0].y).toBeLessThan(0.25)
    expect(h2?.boxes[0].y).toBeGreaterThan(0.5)
    expect((h2?.boxes[0].y ?? 0) - (h1?.boxes[0].y ?? 0)).toBeGreaterThan(0.4)

    expect(hRot).toBeDefined()
    expect(hRot?.rotation).toBe(90)
    // Either cleanly verified mapped against rotated Poppler dimensions, or safe quote_only fallback (never invalid box)
    if (hRot?.status === "mapped") {
      expect(hRot.boxes.length).toBeGreaterThanOrEqual(1)
      for (const b of hRot.boxes) {
        expect(b.x).toBeGreaterThanOrEqual(0)
        expect(b.y).toBeGreaterThanOrEqual(0)
        expect(b.x + b.w).toBeLessThanOrEqual(1.001)
        expect(b.y + b.h).toBeLessThanOrEqual(1.001)
      }
    } else {
      expect(hRot?.boxes).toEqual([])
    }
  })
})
