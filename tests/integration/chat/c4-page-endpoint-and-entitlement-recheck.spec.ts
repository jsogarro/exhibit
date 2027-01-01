import sharp from "sharp"
import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeLocalAnswerRules } from "./helpers"

const NOW = "2027-01-01T12:00:00.000Z"

async function makePng(): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width: 16, height: 12, channels: 4, background: { r: 30, g: 80, b: 140, alpha: 1 } } })
      .png()
      .toBuffer(),
  )
}

async function seedDocWithProseAndExhibit(h: Awaited<ReturnType<typeof createChatHarness>>) {
  const wsId = h.principal.workspaceId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "c4-s4-seed" }
  const srcId = h.container.idGen.next("src")
  const docId = h.container.idGen.next("doc")
  const dvId = h.container.idGen.next("dv")
  const itemId = h.container.idGen.next("itm")
  const itemVersionId = h.container.idGen.next("itv")
  const pageAssetId = h.container.idGen.next("ast")

  const page1Text = "Housing supply expansion slowed shelter inflation to 2.4% in 2025."
  const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%minimal\n%%EOF\n")
  const pngBytes = await makePng()

  const lease = await h.container.leases.acquire("blobs", `c4-s4-${docId}`, 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  let pdfSha = ""
  let textSha = ""
  let cropSha = ""
  try {
    pdfSha = (await h.container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })).sha256
    textSha = (await h.container.blobs.put(scope, lease, new TextEncoder().encode(page1Text), { mime: "text/plain", maxBytes: 1024 * 1024 })).sha256
    cropSha = (await h.container.blobs.put(scope, lease, pngBytes, { mime: "image/png", maxBytes: 1024 * 1024 })).sha256
  } finally {
    await h.container.leases.release("blobs", `c4-s4-${docId}`, lease.epoch)
  }

  await h.writer.write((db) => {
    const seq = (
      db
        .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
        .get(wsId) as { readonly s: number }
    ).s
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Seed', '{}', ?)").run(wsId, srcId, NOW)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'housing-2025.pdf', 'Housing Inflation 2025', ?)").run(wsId, docId, srcId, NOW)
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, ?, 2, 'published', ?, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, seq, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare(
      `insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, text_sha256, status)
       values (?, ?, 1, 612, 792, 0, 1, ?, 'ok')`,
    ).run(wsId, dvId, textSha)
    db.prepare(
      `insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, status)
       values (?, ?, 2, 612, 792, 0, 0, 'ok')`,
    ).run(wsId, dvId)
    db.prepare(
      `insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at)
       values (?, ?, ?, 'page', ?, 'image/png', 1, 16, 12, 120, ?)`,
    ).run(wsId, pageAssetId, dvId, cropSha, NOW)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, NOW)
    db.prepare(
      `insert into item_version (
         workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
         title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h,
         crop_sha256, crop_is_page_fallback, search_text, flags_json, extraction_method,
         extraction_status, confidence, provenance_badge, injection_suspect, acl_scope, status, created_at
       ) values (?, ?, ?, ?, 2, 1, 'chart', 'Shelter CPI Chart', 1, 'Figure 1', 'Shelter inflation chart', 0.1, 0.1, 0.8, 0.4, ?, 0, 'Shelter CPI inflation chart', '{}', 'vlm', 'figures_only', 'high', 'unresolved', 0, 'workspace', 'live', ?)`,
    ).run(wsId, itemVersionId, itemId, dvId, cropSha, NOW)
  })

  await h.container.services.index?.indexKeywordForVersion(
    { workspaceId: wsId, actor: { kind: "system", component: "test" }, requestId: `idx-${dvId}` },
    dvId,
  )
  const builtSpan = chunkPageTextSpans({
    hasher: h.container.hasher,
    workspaceId: wsId,
    corpusId: "crp_1",
    documentId: docId,
    documentVersionId: dvId,
    pageNo: 1,
    textSha256: textSha,
    rawText: page1Text,
  })[0]
  return { docId, dvId, itemId, itemVersionId, pageAssetId, textSha, page1Text, builtSpan }
}

describe("C4 version-scoped page endpoint, uncached assets, and live entitlement/trash/restore rechecks", () => {
  it("serves version-scoped page with verified snippet and immediately denies direct uncached assets and history on trash or entitlement revocation, then restores only if entitled", async (ctx) => {
    let draftPayload: Record<string, unknown> = { sentences: [] }
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      return modelOutcome(draftPayload)
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const seeded = await seedDocWithProseAndExhibit(h)
    const exactQuote = "Housing supply expansion slowed shelter inflation to 2.4% in 2025."
    draftPayload = {
      sentences: [
        {
          kind: "quote",
          sentenceId: "q1",
          quote: exactQuote,
          spanRef: {
            spanId: seeded.builtSpan.spanId,
            documentVersionId: seeded.dvId,
            pageNo: 1,
            textSha256: seeded.textSha,
            normStart: seeded.builtSpan.normStart,
            normEnd: seeded.builtSpan.normEnd,
          },
        },
      ],
      exhibits: [{ itemVersionId: seeded.itemVersionId, documentVersionId: seeded.dvId, kind: "chart" }],
      requestedExhibitTypes: ["chart"],
    }

    // 1. Version-scoped page endpoint works with no-store Cache-Control and verified snippet
    const pageUrl = `/v1/documents/${seeded.docId}/versions/${seeded.dvId}/pages/1?normStart=${String(seeded.builtSpan.normStart)}&normEnd=${String(seeded.builtSpan.normEnd)}&textSha256=${seeded.textSha}`
    const pageRes = await h.callApi("GET", pageUrl)
    expect(pageRes.status).toBe(200)
    expect(pageRes.headers.get("cache-control")).toBe("private, no-store")
    const pageBody = (await pageRes.json()) as {
      readonly documentVersionId: string
      readonly pageNo: number
      readonly snippet: string | null
      readonly pageImageUrl: string | null
      readonly pdfUrl: string
      readonly highlight: { readonly status: string } | null
    }
    expect(pageBody.documentVersionId).toBe(seeded.dvId)
    expect(pageBody.pageNo).toBe(1)
    expect(pageBody.snippet).toBe(exactQuote)
    expect(pageBody.pageImageUrl).toBe(`/v1/assets/${seeded.pageAssetId}`)
    expect(pageBody.pdfUrl).toBe(`/v1/documents/${seeded.docId}/versions/${seeded.dvId}/pdf#page=1`)
    expect(pageBody.highlight?.status).toBe("quote_only") // synthetic PDF has no glyph stream

    // Wrong digest never leaks snippet
    const badDigestRes = await h.callApi(
      "GET",
      `/v1/documents/${seeded.docId}/versions/${seeded.dvId}/pages/1?normStart=0&normEnd=10&textSha256=${"0".repeat(64)}`,
    )
    expect(badDigestRes.status).toBe(200)
    expect(((await badDigestRes.json()) as { readonly snippet: string | null }).snippet).toBeNull()

    // 2. Run a conversation turn releasing both quote + exhibit
    const conv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: seeded.docId, documentVersionId: seeded.dvId }] },
    })).json()) as { readonly id: string }
    await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "What slowed shelter inflation? Show me the chart." },
    })
    await drainWorkerJobs(h.container)

    const beforeTrash = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as {
      readonly turns: readonly {
        readonly answer: {
          readonly sentences: readonly { readonly text: string | null; readonly inTrash?: true; readonly spanRefs?: readonly { readonly quote: string }[] }[]
          readonly exhibits?: readonly { readonly itemVersionId: string }[]
        } | null
        readonly exhibits: readonly { readonly itemVersionId: string }[]
      }[]
    }
    expect(beforeTrash.turns[0].answer?.sentences[0].text).toContain(exactQuote)
    expect(beforeTrash.turns[0].exhibits).toHaveLength(1)

    // 3. Trash document -> immediate denial on direct uncached page/crop/asset/pdf + immediate history redaction + blocked dispatch
    await h.container.services.deletion?.trashDocument(h.principal, seeded.docId, { requestId: "c4-trash" })
    const noCache = { "cache-control": "no-cache" }
    expect((await h.callApi("GET", pageUrl, { headers: noCache })).status).toBe(404)
    expect((await h.callApi("GET", `/v1/items/${seeded.itemId}/crop?version=${seeded.itemVersionId}`, { headers: noCache })).status).toBe(404)
    expect((await h.callApi("GET", `/v1/assets/${seeded.pageAssetId}`, { headers: noCache })).status).toBe(404)
    expect((await h.callApi("GET", `/v1/documents/${seeded.docId}/versions/${seeded.dvId}/pdf`, { headers: noCache })).status).toBe(404)

    const whileTrashed = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as typeof beforeTrash & {
      readonly scopeStatus: string
    }
    expect(whileTrashed.scopeStatus).toBe("stale")
    expect(whileTrashed.turns[0].answer?.sentences[0].text).toBeNull()
    expect(whileTrashed.turns[0].answer?.sentences[0].inTrash).toBe(true)
    expect(whileTrashed.turns[0].answer?.sentences[0].spanRefs?.[0].quote).toBe("")
    expect(whileTrashed.turns[0].exhibits).toEqual([])
    expect(whileTrashed.turns[0].answer?.exhibits).toEqual([])

    const blockedFollowUp = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Follow-up while trashed" },
    })
    expect(blockedFollowUp.status).toBe(409)

    // 4. Restore document -> fresh authorization restores live history & uncached endpoints
    const restored = await h.container.services.deletion?.restoreDocument(h.principal, seeded.docId, { requestId: "c4-restore" })
    expect(restored?.status).toBe("restored")
    expect((await h.callApi("GET", pageUrl, { headers: noCache })).status).toBe(200)
    expect((await h.callApi("GET", `/v1/items/${seeded.itemId}/crop?version=${seeded.itemVersionId}`, { headers: noCache })).status).toBe(200)
    const afterRestore = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as typeof beforeTrash
    expect(afterRestore.turns[0].answer?.sentences[0].text).toContain(exactQuote)
    expect(afterRestore.turns[0].exhibits).toHaveLength(1)

    // 5. Revoke item entitlement (acl_scope = 'restricted') -> immediate denial on crop/citation/source/page-2, history exhibit redaction, and stale scope on dispatch
    await h.writer.write((db) => {
      db.prepare("update item_version set acl_scope = 'restricted' where workspace_id = ? and id = ?").run(
        h.principal.workspaceId,
        seeded.itemVersionId as Id<"itv">,
      )
    })
    expect((await h.callApi("GET", `/v1/items/${seeded.itemId}/crop?version=${seeded.itemVersionId}`, { headers: noCache })).status).toBe(404)
    expect((await h.callApi("GET", `/v1/items/${seeded.itemId}/citation?version=${seeded.itemVersionId}`, { headers: noCache })).status).toBe(404)
    expect((await h.callApi("GET", `/v1/items/${seeded.itemId}/source?version=${seeded.itemVersionId}`, { headers: noCache })).status).toBe(404)
    expect((await h.callApi("GET", `/v1/documents/${seeded.docId}/versions/${seeded.dvId}/pages/2`, { headers: noCache })).status).toBe(404)

    const afterRevoke = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as typeof beforeTrash & {
      readonly scopeStatus: string
    }
    expect(afterRevoke.turns[0].exhibits).toEqual([])
    expect(afterRevoke.turns[0].answer?.exhibits).toEqual([])
    expect(afterRevoke.scopeStatus).toBe("stale")
    expect((await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, { body: { question: "After ACL revoke" } })).status).toBe(409)
  })
})
