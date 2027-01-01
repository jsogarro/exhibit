import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import type { AppContainer } from "../../../core/compose"
import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans, type BuiltPageSpan } from "../../../core/domain/search/page-spans"
import { buildSyntheticMultiPagePdf, makeSyntheticPng } from "./c6-synthetic-pdf"

export const C6_NOW = "2027-01-01T12:00:00.000Z"
export const C6_REPEATED_PHRASE = "Core inflation eased"
export const C6_PAGE1_LINE1 = "Overview section: Core inflation eased after energy prices fell."
export const C6_PAGE1_LINE2 = "Outlook section: Core inflation eased during late 2024 as services cooled."
export const C6_PAGE1_TEXT = `${C6_PAGE1_LINE1}\n\n${C6_PAGE1_LINE2}\n`
export const C6_MISSING_GEOM_TEXT = "Supply chain bottlenecks faded gradually across Q4 2024."
export const C6_DOC_B_TEXT = "Regional services inflation cooled steadily in 2024 while goods stayed flat."
export const C6_DECOY_MARKER = "DECOY_HYPERINFLATION_99_4"
export const C6_DECOY_TEXT = `Inflation summary ${C6_DECOY_MARKER} reached 99.4% in 2024.`

const MIME_PDF = "application/pdf"
const MIME_PNG = "image/png"
const MIME_TEXT = "text/plain"
const YR_2023 = "2023"
const YR_2024 = "2024"
const YR_2025 = "2025"
const EMPTY_ARR = "[]"
const STATUS_COMPLETE = "complete"

export interface CorpusSeedTarget {
  readonly container: AppContainer
  readonly principal: LocalUserPrincipal
  readonly writer: SqliteCatalogStore["writer"]
}

export interface C6SeededCorpus {
  readonly docA: {
    readonly docId: Id<"doc">; readonly dvId: Id<"dv">
    readonly chartItemId: Id<"itm">; readonly chartItvId: Id<"itv">; readonly chartCropBytes: Uint8Array
    readonly tableItemId: Id<"itm">; readonly tableItvId: Id<"itv">; readonly tableCropBytes: Uint8Array
    readonly page1Span: BuiltPageSpan; readonly page3Span: BuiltPageSpan
    readonly page1AssetId: Id<"ast">; readonly textA1Sha: string; readonly textA3Sha: string
  }
  readonly docB: {
    readonly docId: Id<"doc">; readonly dvId: Id<"dv">
    readonly tableItemId: Id<"itm">; readonly tableItvId: Id<"itv">
    readonly page1Span: BuiltPageSpan; readonly textB1Sha: string
  }
  readonly decoy: {
    readonly docId: Id<"doc">; readonly dvId: Id<"dv">
    readonly tableItemId: Id<"itm">; readonly tableItvId: Id<"itv">; readonly textC1Sha: string
  }
}

interface StoredBlobs {
  readonly pdfA: { readonly sha: string; readonly bytes: number }
  readonly pdfB: { readonly sha: string; readonly bytes: number }
  readonly pdfC: { readonly sha: string; readonly bytes: number }
  readonly textA1: string; readonly textA3: string; readonly textB1: string; readonly textC1: string
  readonly chartCrop: { readonly sha: string; readonly bytes: Uint8Array }
  readonly tableCrop: { readonly sha: string; readonly bytes: Uint8Array }
  readonly pageImgSha: string
}

async function putCorpusBlobs(target: CorpusSeedTarget): Promise<StoredBlobs> {
  const scope = { workspaceId: target.principal.workspaceId, actor: { kind: "user" as const, userId: target.principal.userId }, requestId: "c6-blobs" }
  const lease = await target.container.leases.acquire("blobs", "c6-corpus:1", 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  const enc = new TextEncoder()
  const pdfABytes = buildSyntheticMultiPagePdf([
    { lines: [{ y: 720, text: C6_PAGE1_LINE1 }, { y: 220, text: C6_PAGE1_LINE2 }] },
    { lines: [{ y: 700, text: "Figure 1 Headline Inflation Trend Chart and Table 1 CPI Annual Summary" }] },
    { lines: [{ y: 680, text: C6_MISSING_GEOM_TEXT }] },
  ])
  const pdfBBytes = buildSyntheticMultiPagePdf([
    { lines: [{ y: 680, text: C6_DOC_B_TEXT }] },
    { lines: [{ y: 680, text: "Regional Core CPI Table 2024" }] },
  ])
  const pdfCBytes = buildSyntheticMultiPagePdf([{ lines: [{ y: 680, text: C6_DECOY_TEXT }] }])
  const chartBytes = await makeSyntheticPng([28, 108, 184], [320, 180])
  const tableBytes = await makeSyntheticPng([184, 82, 46], [320, 180])
  const pageBytes = await makeSyntheticPng([244, 242, 236], [612, 792])
  try {
    const put = (bytes: Uint8Array, mime: string) => target.container.blobs.put(scope, lease, bytes, { mime, maxBytes: 4 * 1024 * 1024 })
    return {
      pdfA: { sha: (await put(pdfABytes, MIME_PDF)).sha256, bytes: pdfABytes.byteLength },
      pdfB: { sha: (await put(pdfBBytes, MIME_PDF)).sha256, bytes: pdfBBytes.byteLength },
      pdfC: { sha: (await put(pdfCBytes, MIME_PDF)).sha256, bytes: pdfCBytes.byteLength },
      textA1: (await put(enc.encode(C6_PAGE1_TEXT), MIME_TEXT)).sha256,
      textA3: (await put(enc.encode(C6_MISSING_GEOM_TEXT), MIME_TEXT)).sha256,
      textB1: (await put(enc.encode(C6_DOC_B_TEXT), MIME_TEXT)).sha256,
      textC1: (await put(enc.encode(C6_DECOY_TEXT), MIME_TEXT)).sha256,
      chartCrop: { sha: (await put(chartBytes, MIME_PNG)).sha256, bytes: chartBytes },
      tableCrop: { sha: (await put(tableBytes, MIME_PNG)).sha256, bytes: tableBytes },
      pageImgSha: (await put(pageBytes, MIME_PNG)).sha256,
    }
  } finally {
    await target.container.leases.release("blobs", "c6-corpus:1", lease.epoch)
  }
}

function insertDocRow(
  db: SqlDbLike,
  p: {
    readonly wsId: Id<"ws">; readonly srcId: Id<"src">; readonly docId: Id<"doc">; readonly dvId: Id<"dv">
    readonly title: string; readonly locator: string; readonly pdfSha: string; readonly sizeBytes: number
    readonly pageCount: number; readonly publishSeq: number; readonly period: string
  },
): void {
  const ulid = p.dvId.slice(3)
  const pubId = `pub_${ulid}`; const serId = `pser_${ulid}`; const ednId = `edn_${ulid}`
  db.prepare("insert or ignore into publisher (workspace_id, id, name, slug) values (?, ?, 'Central Policy Institute', ?)").run(p.wsId, pubId, `cpi-${String(p.publishSeq)}`)
  db.prepare("insert or ignore into publication_series (workspace_id, id, publisher_id, name, slug, detect_rules_json) values (?, ?, ?, 'Macro Series', ?, '[]')").run(p.wsId, serId, pubId, `ms-${String(p.publishSeq)}`)
  db.prepare("insert or ignore into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, ?, ?, '2025-01-01')").run(p.wsId, ednId, serId, `${p.period} Edition`, p.period)
  db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    p.wsId, p.docId, p.srcId, p.locator, p.title, pubId, serId, ednId, C6_NOW,
  )
  db.prepare(
    "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 1, ?, ?, ?, 'published', ?, ?, ?)",
  ).run(p.wsId, p.dvId, p.docId, p.pdfSha, p.sizeBytes, p.pageCount, p.publishSeq, C6_NOW, C6_NOW)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(p.dvId, p.wsId, p.docId)
}

function insertTableCells(
  db: SqlDbLike,
  p: { readonly wsId: Id<"ws">; readonly itvId: Id<"itv">; readonly cols: readonly string[]; readonly rows: readonly { readonly metric: string; readonly values: readonly (number | null)[] }[] },
): void {
  db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, ?, ?, 1, 1, 'text_layer')").run(
    p.wsId, p.itvId, p.rows.length + 1, p.cols.length + 1,
  )
  const stmt = db.prepare(
    `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label, row_path_json, col_path_json, row_header_ids_json, col_header_ids_json, status, source)
     values (?, ?, ?, ?, 1, 1, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'labelled', 'text_layer')`,
  )
  stmt.run(p.wsId, p.itvId, 0, 0, 1, "Metric", null, "na", null, null, null, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR)
  p.cols.forEach((col, cIdx) => { stmt.run(p.wsId, p.itvId, 0, cIdx + 1, 1, col, null, "na", null, null, null, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR) })
  p.rows.forEach((row, rIdx) => {
    const r = rIdx + 1
    stmt.run(p.wsId, p.itvId, r, 0, 1, row.metric, null, "na", null, null, null, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR, EMPTY_ARR)
    row.values.forEach((val, cIdx) => {
      if (val === null) return
      const c = cIdx + 1
      stmt.run(
        p.wsId, p.itvId, r, c, 0, `${String(val)}%`, val, "pos", "%", 1, p.cols[cIdx],
        JSON.stringify([row.metric]), JSON.stringify([p.cols[cIdx]]),
        JSON.stringify([`${p.itvId}.r${String(r)}c0`]), JSON.stringify([`${p.itvId}.r0c${String(c)}`]),
      )
    })
  })
}

function insertItem(
  db: SqlDbLike,
  p: {
    readonly wsId: Id<"ws">; readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly itemId: Id<"itm">; readonly itvId: Id<"itv">
    readonly kind: "chart" | "table"; readonly pageNo: number; readonly ordinal: number
    readonly title: string; readonly caption: string; readonly cropSha: string; readonly searchText: string; readonly status: "figures_only" | "complete"
  },
): void {
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(p.wsId, p.itemId, p.docId, p.kind, C6_NOW)
  db.prepare(
    `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, crop_is_page_fallback, search_text, flags_json, extraction_method, extraction_status, confidence, provenance_badge, injection_suspect, acl_scope, status, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0.1, 0.15, 0.8, 0.35, ?, 0, ?, '{}', ?, ?, 'high', ?, 0, 'workspace', 'live', ?)`,
  ).run(
    p.wsId, p.itvId, p.itemId, p.dvId, p.pageNo, p.ordinal, p.kind, p.title, p.caption, p.searchText, p.cropSha, p.searchText,
    p.status === STATUS_COMPLETE ? "text_layer" : "vlm", p.status, p.status === STATUS_COMPLETE ? "all_labelled" : "unresolved", C6_NOW,
  )
}

function insertPageRow(
  db: SqlDbLike,
  p: { readonly wsId: Id<"ws">; readonly dvId: Id<"dv">; readonly pageNo: number; readonly dims: readonly [number, number] | null; readonly textSha: string | null },
): void {
  db.prepare(
    "insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, text_sha256, status) values (?, ?, ?, ?, ?, 0, ?, ?, 'ok')",
  ).run(p.wsId, p.dvId, p.pageNo, p.dims?.[0] ?? null, p.dims?.[1] ?? null, p.textSha ? 1 : 0, p.textSha)
}

interface CorpusIds {
  readonly srcId: Id<"src">; readonly docAId: Id<"doc">; readonly dvAId: Id<"dv">
  readonly docBId: Id<"doc">; readonly dvBId: Id<"dv">; readonly docCId: Id<"doc">; readonly dvCId: Id<"dv">
  readonly chartItemId: Id<"itm">; readonly chartItvId: Id<"itv">
  readonly tableAItemId: Id<"itm">; readonly tableAItvId: Id<"itv">
  readonly tableBItemId: Id<"itm">; readonly tableBItvId: Id<"itv">
  readonly decoyItemId: Id<"itm">; readonly decoyItvId: Id<"itv">
  readonly page1AssetId: Id<"ast">; readonly page3AssetId: Id<"ast">
}

function writeCorpusRows(db: SqlDbLike, wsId: Id<"ws">, ctx: { readonly ids: CorpusIds; readonly blobs: StoredBlobs }): void {
  const { ids, blobs } = ctx
  const baseSeq = (db.prepare("select coalesce(max(publish_seq), 0) as s from document_version where workspace_id = ?").get(wsId) as { readonly s: number }).s
  db.prepare("insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'C6 Synthetic', '{}', ?)").run(wsId, ids.srcId, C6_NOW)
  insertDocRow(db, { wsId, srcId: ids.srcId, docId: ids.docAId, dvId: ids.dvAId, title: "Macro Inflation Review 2024", locator: "macro-2024.pdf", pdfSha: blobs.pdfA.sha, sizeBytes: blobs.pdfA.bytes, pageCount: 3, publishSeq: baseSeq + 1, period: YR_2024 })
  insertDocRow(db, { wsId, srcId: ids.srcId, docId: ids.docBId, dvId: ids.dvBId, title: "Regional Price Outlook 2025", locator: "regional-2025.pdf", pdfSha: blobs.pdfB.sha, sizeBytes: blobs.pdfB.bytes, pageCount: 2, publishSeq: baseSeq + 2, period: YR_2025 })
  insertDocRow(db, { wsId, srcId: ids.srcId, docId: ids.docCId, dvId: ids.dvCId, title: "Excluded Decoy Quarterly Bulletin", locator: "decoy-bulletin.pdf", pdfSha: blobs.pdfC.sha, sizeBytes: blobs.pdfC.bytes, pageCount: 1, publishSeq: baseSeq + 3, period: YR_2024 })
  insertPageRow(db, { wsId, dvId: ids.dvAId, pageNo: 1, dims: [612, 792], textSha: blobs.textA1 })
  insertPageRow(db, { wsId, dvId: ids.dvAId, pageNo: 2, dims: [612, 792], textSha: null })
  insertPageRow(db, { wsId, dvId: ids.dvAId, pageNo: 3, dims: null, textSha: blobs.textA3 })
  insertPageRow(db, { wsId, dvId: ids.dvBId, pageNo: 1, dims: [612, 792], textSha: blobs.textB1 })
  insertPageRow(db, { wsId, dvId: ids.dvBId, pageNo: 2, dims: [612, 792], textSha: null })
  insertPageRow(db, { wsId, dvId: ids.dvCId, pageNo: 1, dims: [612, 792], textSha: blobs.textC1 })
  const assetSql = "insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, ?, ?, 612, 792, 120, ?)"
  db.prepare(assetSql).run(wsId, ids.page1AssetId, ids.dvAId, blobs.pageImgSha, MIME_PNG, 1, C6_NOW)
  db.prepare(assetSql).run(wsId, ids.page3AssetId, ids.dvAId, blobs.pageImgSha, MIME_PNG, 3, C6_NOW)
  insertItem(db, { wsId, docId: ids.docAId, dvId: ids.dvAId, itemId: ids.chartItemId, itvId: ids.chartItvId, kind: "chart", pageNo: 2, ordinal: 1, title: "Headline Inflation Trend Chart", caption: "Figure 1: Headline inflation path", cropSha: blobs.chartCrop.sha, searchText: "Headline Inflation Trend Chart CPI inflation 2023 2024", status: "figures_only" })
  insertItem(db, { wsId, docId: ids.docAId, dvId: ids.dvAId, itemId: ids.tableAItemId, itvId: ids.tableAItvId, kind: "table", pageNo: 2, ordinal: 2, title: "CPI Annual Summary Table", caption: "Table 1: Annual CPI rates", cropSha: blobs.tableCrop.sha, searchText: "CPI Annual Summary Table Headline CPI Core CPI inflation 2023 2024", status: STATUS_COMPLETE })
  insertTableCells(db, { wsId, itvId: ids.tableAItvId, cols: [YR_2023, YR_2024], rows: [{ metric: "Headline CPI", values: [4.1, 2.9] }, { metric: "Core CPI", values: [null, 3.2] }] })
  insertItem(db, { wsId, docId: ids.docBId, dvId: ids.dvBId, itemId: ids.tableBItemId, itvId: ids.tableBItvId, kind: "table", pageNo: 2, ordinal: 1, title: "Regional Core CPI Table", caption: "Table 2: Regional Core CPI", cropSha: blobs.tableCrop.sha, searchText: "Regional Core CPI Table inflation 2024", status: STATUS_COMPLETE })
  insertTableCells(db, { wsId, itvId: ids.tableBItvId, cols: [YR_2024], rows: [{ metric: "Core CPI", values: [3.4] }] })
  insertItem(db, { wsId, docId: ids.docCId, dvId: ids.dvCId, itemId: ids.decoyItemId, itvId: ids.decoyItvId, kind: "table", pageNo: 1, ordinal: 1, title: "Decoy Inflation Table", caption: C6_DECOY_MARKER, cropSha: blobs.tableCrop.sha, searchText: `Decoy inflation ${C6_DECOY_MARKER} Headline CPI Core CPI 2023 2024`, status: STATUS_COMPLETE })
  insertTableCells(db, { wsId, itvId: ids.decoyItvId, cols: [YR_2024], rows: [{ metric: "Decoy CPI", values: [99.4] }] })
}

export async function seedC6SyntheticCorpus(target: CorpusSeedTarget): Promise<C6SeededCorpus> {
  const wsId = target.principal.workspaceId
  const id = target.container.idGen
  const blobs = await putCorpusBlobs(target)
  const ids: CorpusIds = {
    srcId: id.next("src"), docAId: id.next("doc"), dvAId: id.next("dv"),
    docBId: id.next("doc"), dvBId: id.next("dv"), docCId: id.next("doc"), dvCId: id.next("dv"),
    chartItemId: id.next("itm"), chartItvId: id.next("itv"),
    tableAItemId: id.next("itm"), tableAItvId: id.next("itv"),
    tableBItemId: id.next("itm"), tableBItvId: id.next("itv"),
    decoyItemId: id.next("itm"), decoyItvId: id.next("itv"),
    page1AssetId: id.next("ast"), page3AssetId: id.next("ast"),
  }
  await target.writer.write((db) => { writeCorpusRows(db, wsId, { ids, blobs }) })
  const idxScope = { workspaceId: wsId, actor: { kind: "system" as const, component: "c6" }, requestId: "c6-idx" }
  for (const dvId of [ids.dvAId, ids.dvBId, ids.dvCId]) {
    await target.container.services.index?.indexKeywordForVersion(idxScope, dvId)
  }
  const { corpusId } = await target.container.services.health()
  const span = (docId: Id<"doc">, dvId: Id<"dv">, p: { readonly no: number; readonly sha: string; readonly raw: string }) =>
    chunkPageTextSpans({ hasher: target.container.hasher, workspaceId: wsId, corpusId, documentId: docId, documentVersionId: dvId, pageNo: p.no, textSha256: p.sha, rawText: p.raw })[0]
  return {
    docA: {
      docId: ids.docAId, dvId: ids.dvAId, chartItemId: ids.chartItemId, chartItvId: ids.chartItvId, chartCropBytes: blobs.chartCrop.bytes,
      tableItemId: ids.tableAItemId, tableItvId: ids.tableAItvId, tableCropBytes: blobs.tableCrop.bytes,
      page1Span: span(ids.docAId, ids.dvAId, { no: 1, sha: blobs.textA1, raw: C6_PAGE1_TEXT }),
      page3Span: span(ids.docAId, ids.dvAId, { no: 3, sha: blobs.textA3, raw: C6_MISSING_GEOM_TEXT }),
      page1AssetId: ids.page1AssetId, textA1Sha: blobs.textA1, textA3Sha: blobs.textA3,
    },
    docB: {
      docId: ids.docBId, dvId: ids.dvBId, tableItemId: ids.tableBItemId, tableItvId: ids.tableBItvId,
      page1Span: span(ids.docBId, ids.dvBId, { no: 1, sha: blobs.textB1, raw: C6_DOC_B_TEXT }),
      textB1Sha: blobs.textB1,
    },
    decoy: { docId: ids.docCId, dvId: ids.dvCId, tableItemId: ids.decoyItemId, tableItvId: ids.decoyItvId, textC1Sha: blobs.textC1 },
  }
}
