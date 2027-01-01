import { createHash } from "node:crypto"

import sharp from "sharp"
import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { parsePngTextChunks } from "../../../core/domain/export/png-text"
import type { Id } from "../../../core/domain/ids"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { createChatHarness, makeLocalAnswerRules } from "./helpers"

const NOW = "2027-01-01T12:00:00.000Z"

async function makeSyntheticPng(r: number, g: number, b: number): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width: 24, height: 16, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer()
  return new Uint8Array(buf)
}

async function seedExhibitDoc(
  h: Awaited<ReturnType<typeof createChatHarness>>,
  params: {
    readonly title: string
    readonly locator: string
    readonly items: readonly {
      readonly kind: "chart" | "table"
      readonly title: string
      readonly caption: string
      readonly pageNo: number
      readonly rgb: readonly [number, number, number]
      readonly aclScope?: string
    }[]
  },
) {
  const wsId = h.principal.workspaceId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "c4-exhibit-seed" }
  const srcId = h.container.idGen.next("src")
  const docId = h.container.idGen.next("doc")
  const dvId = h.container.idGen.next("dv")
  const pubId = h.container.idGen.next("pub")
  const serId = h.container.idGen.next("pser")
  const ednId = h.container.idGen.next("edn")
  const pdfBytes = new TextEncoder().encode(`%PDF-1.4\n%${params.locator}\n%%EOF\n`)

  const lease = await h.container.leases.acquire("blobs", `c4-ex-${docId}`, 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  let pdfSha = ""
  const itemCrops: { readonly bytes: Uint8Array; readonly sha256: string }[] = []
  try {
    pdfSha = (await h.container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })).sha256
    for (const item of params.items) {
      const png = await makeSyntheticPng(item.rgb[0], item.rgb[1], item.rgb[2])
      const ref = await h.container.blobs.put(scope, lease, png, { mime: "image/png", maxBytes: 1024 * 1024 })
      itemCrops.push({ bytes: png, sha256: ref.sha256 })
    }
  } finally {
    await h.container.leases.release("blobs", `c4-ex-${docId}`, lease.epoch)
  }

  const seededItems: {
    readonly itemId: Id<"itm">
    readonly itemVersionId: Id<"itv">
    readonly kind: "chart" | "table"
    readonly cropBytes: Uint8Array
    readonly cropSha256: string
  }[] = []

  await h.writer.write((db) => {
    const nextPublishSeq = (
      db
        .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
        .get(wsId) as { readonly s: number }
    ).s
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Seed', '{}', ?)").run(wsId, srcId, NOW)
    db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Central Bank', ?)").run(wsId, pubId, `cb-${pubId}`)
    db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug, detect_rules_json) values (?, ?, ?, 'Inflation Review', ?, '[]')").run(wsId, serId, pubId, `ir-${serId}`)
    db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, '2025 Annual', '2025', '2025-12-01')").run(wsId, ednId, serId)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      wsId, docId, srcId, params.locator, params.title, pubId, serId, ednId, NOW,
    )
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, ?, 5, 'published', ?, ?, ?)`,
    ).run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, nextPublishSeq, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)

    params.items.forEach((spec, idx) => {
      const itemId = h.container.idGen.next("itm")
      const itemVersionId = h.container.idGen.next("itv")
      const crop = itemCrops[idx]
      db.prepare(
        `insert or ignore into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, status)
         values (?, ?, ?, 612, 792, 0, 1, 'ok')`,
      ).run(wsId, dvId, spec.pageNo)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(
        wsId, itemId, docId, spec.kind, NOW,
      )
      db.prepare(
        `insert into item_version (
           workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
           title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h,
           crop_sha256, crop_is_page_fallback, search_text, flags_json, extraction_method,
           extraction_status, confidence, provenance_badge, injection_suspect, acl_scope, status, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0.1, 0.15, 0.8, 0.35, ?, 0, ?, '{}', 'vlm', 'figures_only', 'high', 'unresolved', 0, ?, 'live', ?)`,
      ).run(
        wsId, itemVersionId, itemId, dvId, spec.pageNo, idx + 1, spec.kind,
        spec.title, spec.caption, `${spec.title} inflation exhibit`, crop.sha256,
        `${spec.title} ${spec.caption} inflation`, spec.aclScope ?? "workspace", NOW,
      )
      seededItems.push({ itemId, itemVersionId, kind: spec.kind, cropBytes: crop.bytes, cropSha256: crop.sha256 })
    })
  })

  await h.container.services.index?.indexKeywordForVersion(
    { workspaceId: wsId, actor: { kind: "system", component: "test" }, requestId: `idx-${dvId}` },
    dvId,
  )
  return { docId, dvId, items: seededItems }
}

describe("C4 ordered display-only exhibits, original versioned crop bytes, and separate citation metadata", () => {
  it("releases ordered deduplicated chart/table cards without numeric claims, rejects invalid/unselected refs, and serves exact original crop bytes + separate citation", async (ctx) => {
    let draftExhibits: readonly { readonly itemVersionId: string; readonly documentVersionId: string; readonly kind?: "chart" | "table" }[] = []
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      return modelOutcome({
        sentences: [],
        exhibits: draftExhibits,
        requestedExhibitTypes: ["chart", "table"],
      })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })

    const pinned = await seedExhibitDoc(h, {
      title: "Inflation Report 2025",
      locator: "inflation-2025.pdf",
      items: [
        { kind: "chart", title: "Headline CPI Chart", caption: "Figure 1: Headline CPI", pageNo: 2, rgb: [20, 90, 180] },
        { kind: "table", title: "CPI Components Table", caption: "Table 1: CPI breakdown", pageNo: 3, rgb: [180, 60, 40] },
        { kind: "table", title: "Restricted Internal Table", caption: "Confidential", pageNo: 4, rgb: [10, 10, 10], aclScope: "restricted" },
      ],
    })
    const decoy = await seedExhibitDoc(h, {
      title: "Unselected Decoy Report",
      locator: "decoy.pdf",
      items: [{ kind: "chart", title: "Decoy Chart", caption: "Decoy Fig", pageNo: 1, rgb: [99, 99, 99] }],
    })

    const [chartItem, tableItem, restrictedItem] = pinned.items
    const [decoyChart] = decoy.items
    draftExhibits = [
      { itemVersionId: chartItem.itemVersionId, documentVersionId: pinned.dvId, kind: "chart" },
      { itemVersionId: tableItem.itemVersionId, documentVersionId: pinned.dvId, kind: "table" },
      // Duplicate -> deduplicated
      { itemVersionId: chartItem.itemVersionId, documentVersionId: pinned.dvId, kind: "chart" },
      // Wrong type claim -> dropped
      { itemVersionId: tableItem.itemVersionId, documentVersionId: pinned.dvId, kind: "chart" },
      // Unselected decoy -> dropped
      { itemVersionId: decoyChart.itemVersionId, documentVersionId: decoy.dvId, kind: "chart" },
      // Restricted ACL -> dropped
      { itemVersionId: restrictedItem.itemVersionId, documentVersionId: pinned.dvId, kind: "table" },
      // Invented ID -> dropped
      { itemVersionId: "itv_01ARZ3NDEKTSV4RRFFQ69G5FFF", documentVersionId: pinned.dvId, kind: "chart" },
    ]

    const convRes = await h.callApi("POST", "/v1/conversations", {
      body: { title: "Show figures", sources: [{ documentId: pinned.docId, documentVersionId: pinned.dvId }] },
    })
    expect(convRes.status).toBe(201)
    const conv = (await convRes.json()) as { readonly id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Show me the chart and the table behind inflation" },
    })
    expect(turnRes.status).toBe(202)
    await drainWorkerJobs(h.container)

    const detailRes = await h.callApi("GET", `/v1/conversations/${conv.id}`)
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as {
      readonly turns: readonly {
        readonly state: string
        readonly answer: {
          readonly state: string
          readonly exhibits?: readonly {
            readonly itemId: string
            readonly itemVersionId: string
            readonly kind: "chart" | "table"
            readonly title: string
            readonly caption: string | null
            readonly documentTitle: string
            readonly pageNo: number
            readonly cropSha256: string | null
            readonly cropUrl: string
            readonly copyPngUrl: string
            readonly citationUrl: string
            readonly sourceUrl: string
            readonly pageUrl: string
            readonly pdfUrl: string
            readonly citationText: string
            readonly actions: {
              readonly canOpenSource: boolean
              readonly canCopyImage: boolean
              readonly canDownloadCrop: boolean
              readonly canOpenPdf: boolean
            }
          }[]
          readonly exhibitCoverage?: {
            readonly requestedTypes: readonly string[]
            readonly foundTypes: readonly string[]
            readonly missingTypes: readonly string[]
            readonly droppedCount: number
          }
        } | null
        readonly exhibits: readonly { readonly itemVersionId: string; readonly cropUrl: string }[]
      }[]
    }

    const turn = detail.turns[0]
    expect(turn.state).toBe("completed")
    expect(turn.answer?.state).toBe("answered")
    expect(turn.exhibits.map((e) => e.itemVersionId)).toEqual([chartItem.itemVersionId, tableItem.itemVersionId])
    expect(turn.answer?.exhibits?.map((e) => e.itemVersionId)).toEqual([chartItem.itemVersionId, tableItem.itemVersionId])
    expect(turn.answer?.exhibitCoverage).toEqual({
      requestedTypes: ["chart", "table"],
      foundTypes: ["chart", "table"],
      missingTypes: [],
      droppedCount: 4,
    })

    const chartCard = turn.answer?.exhibits?.[0]
    expect(chartCard).toBeDefined()
    if (!chartCard) throw new Error("Missing chartCard")
    expect(chartCard.cropUrl).toBe(`/v1/items/${chartItem.itemId}/crop?version=${chartItem.itemVersionId}`)
    expect(chartCard.copyPngUrl).toBe(`/v1/items/${chartItem.itemId}/export?format=png&view=crop&version=${chartItem.itemVersionId}`)
    expect(chartCard.citationUrl).toBe(`/v1/items/${chartItem.itemId}/citation?version=${chartItem.itemVersionId}`)
    expect(chartCard.sourceUrl).toBe(`/v1/items/${chartItem.itemId}/source?version=${chartItem.itemVersionId}`)
    expect(chartCard.actions).toEqual({ canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true })

    // 1. Original versioned crop bytes MUST match stored pixels byte-for-byte
    const origCropRes = await h.callApi("GET", chartCard.cropUrl)
    expect(origCropRes.status).toBe(200)
    const origCropBytes = new Uint8Array(await origCropRes.arrayBuffer())
    expect(createHash("sha256").update(origCropBytes).digest("hex")).toBe(chartItem.cropSha256)
    expect(origCropBytes).toEqual(chartItem.cropBytes)

    // 2. Versioned copy PNG export embeds citation tEXt chunks
    const copyPngRes = await h.callApi("GET", chartCard.copyPngUrl)
    expect(copyPngRes.status).toBe(200)
    const copyPngBytes = new Uint8Array(await copyPngRes.arrayBuffer())
    const chunks = parsePngTextChunks(copyPngBytes)
    expect(chunks.find((c) => c.keyword === "ItemVersion")?.text).toBe(chartItem.itemVersionId)
    expect(chunks.find((c) => c.keyword === "Citation")?.text).toContain("Headline CPI Chart")

    // 3. Separate citation metadata endpoint matches card citation
    const citRes = await h.callApi("GET", chartCard.citationUrl)
    expect(citRes.status).toBe(200)
    const citBody = (await citRes.json()) as { readonly text: string; readonly fields: { readonly itemVersionId: string } }
    expect(citBody.fields.itemVersionId).toBe(chartItem.itemVersionId)
    expect(citBody.text).toBe(chartCard.citationText)

    // 4. Versioned source lookup returns exact pinned version & page
    const srcRes = await h.callApi("GET", chartCard.sourceUrl)
    expect(srcRes.status).toBe(200)
    const srcBody = (await srcRes.json()) as { readonly itemVersionId: string; readonly documentVersionId: string; readonly pageNo: number }
    expect(srcBody.itemVersionId).toBe(chartItem.itemVersionId)
    expect(srcBody.documentVersionId).toBe(pinned.dvId)
    expect(srcBody.pageNo).toBe(2)
  })

  it("reports missing requested exhibit types as partial when only a chart is available for a chart+table request", async (ctx) => {
    let chartItv = ""
    let dvId = ""
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") return modelOutcome({ requested: [], nextQuery: null })
      return modelOutcome({
        sentences: [],
        exhibits: [{ itemVersionId: chartItv, documentVersionId: dvId, kind: "chart" }],
      })
    })
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1" },
      overrides: { role: "worker", gatewayTransport: transport },
    })
    const pinned = await seedExhibitDoc(h, {
      title: "Chart Only Report",
      locator: "chart-only.pdf",
      items: [{ kind: "chart", title: "Headline CPI Chart", caption: "Figure 1", pageNo: 1, rgb: [40, 120, 200] }],
    })
    chartItv = pinned.items[0].itemVersionId
    dvId = pinned.dvId

    const convRes = await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: pinned.docId, documentVersionId: pinned.dvId }] },
    })
    const conv = (await convRes.json()) as { readonly id: string }

    await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "Show me the chart and the table for inflation" },
    })
    await drainWorkerJobs(h.container)

    const detail = (await (await h.callApi("GET", `/v1/conversations/${conv.id}`)).json()) as {
      readonly turns: readonly {
        readonly state: string
        readonly answer: {
          readonly state: string
          readonly exhibitCoverage?: { readonly requestedTypes: readonly string[]; readonly foundTypes: readonly string[]; readonly missingTypes: readonly string[] }
        } | null
      }[]
    }
    expect(detail.turns[0].state).toBe("partial")
    expect(detail.turns[0].answer?.state).toBe("partial")
    expect(detail.turns[0].answer?.exhibitCoverage?.requestedTypes).toEqual(["chart", "table"])
    expect(detail.turns[0].answer?.exhibitCoverage?.foundTypes).toEqual(["chart"])
    expect(detail.turns[0].answer?.exhibitCoverage?.missingTypes).toEqual(["table"])
  })
})
