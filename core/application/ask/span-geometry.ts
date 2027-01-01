import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import type { ReleasedSpanHighlight } from "../../domain/answer/release"
import { mapQuoteToWordBoxes } from "../../domain/answer/span-geometry"
import type { ResolvedQuoteSpan, VerifiedDraft } from "../../domain/answer/verifier"
import type { PageWordBox } from "../../domain/extraction/stage1/tables"
import type { Id } from "../../domain/ids"
import { readStreamToBuffer } from "../assets/helpers"
import type { SqlWriterLike } from "../deletion/types"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { PdfProcessor } from "../ports/pdf"

export interface SpanGeometryDeps {
  readonly writer: SqlWriterLike
  readonly blobs?: BlobStore
  readonly pdf?: Pick<PdfProcessor, "extractPageWordBoxes" | "extractPageWordLayout">
}

interface StoredPageGeometryRow {
  readonly width_pt: number | null
  readonly height_pt: number | null
  readonly rotation: number
  readonly text_sha256: string | null
  readonly text_size_bytes: number | null
  readonly text_mime: string | null
  readonly pdf_sha256: string
  readonly pdf_size_bytes: number
  readonly pdf_mime: string
}

interface LoadedPageWordData {
  readonly widthPt: number | null
  readonly heightPt: number | null
  readonly rotation: number
  readonly rawPageText: string | null
  readonly wordBoxes: readonly PageWordBox[] | null
  readonly bboxPageDimensions: { readonly widthPt: number; readonly heightPt: number } | null
}

function readStoredPageGeometryRow(
  writer: SqlWriterLike,
  params: { readonly workspaceId: Id<"ws">; readonly documentVersionId: string; readonly pageNo: number },
): StoredPageGeometryRow | undefined {
  return writer.readOnly((db) =>
    db
      .prepare(
        `select p.width_pt, p.height_pt, p.rotation, p.text_sha256,
                tb.size_bytes as text_size_bytes, tb.mime as text_mime,
                dv.pdf_sha256, pb.size_bytes as pdf_size_bytes, pb.mime as pdf_mime
         from page p
         join document_version dv on dv.workspace_id = p.workspace_id and dv.id = p.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         join blob pb on pb.workspace_id = dv.workspace_id and pb.sha256 = dv.pdf_sha256
         left join blob tb on tb.workspace_id = p.workspace_id and tb.sha256 = p.text_sha256
         where p.workspace_id = ?
           and p.document_version_id = ?
           and p.page_no = ?
           and d.deleted_at is null`,
      )
      .get(params.workspaceId, params.documentVersionId, params.pageNo) as StoredPageGeometryRow | undefined,
  )
}

async function readOptionalBlobText(
  blobs: BlobStore,
  scope: WorkspaceScope,
  ref: { readonly sha256: string | null; readonly sizeBytes: number | null; readonly mime: string | null },
): Promise<string | null> {
  if (!ref.sha256 || ref.sizeBytes === null || !ref.mime) return null
  if (!(await blobs.exists(scope, ref.sha256))) return null
  const stream = await blobs.get(scope, {
    workspaceId: scope.workspaceId,
    sha256: ref.sha256,
    sizeBytes: ref.sizeBytes,
    mime: ref.mime,
  })
  return (await readStreamToBuffer(stream)).toString("utf8")
}

async function extractWordBoxesForPdfBlob(
  deps: SpanGeometryDeps,
  scope: WorkspaceScope,
  params: { readonly pdfSha256: string; readonly sizeBytes: number; readonly mime: string; readonly pageNo: number },
): Promise<{
  readonly words: readonly PageWordBox[] | null
  readonly bboxPageDimensions: { readonly widthPt: number; readonly heightPt: number } | null
}> {
  if (!deps.blobs || !deps.pdf) return { words: null, bboxPageDimensions: null }
  if (!(await deps.blobs.exists(scope, params.pdfSha256))) return { words: null, bboxPageDimensions: null }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-span-geo-"))
  try {
    const stream = await deps.blobs.get(scope, {
      workspaceId: scope.workspaceId,
      sha256: params.pdfSha256,
      sizeBytes: params.sizeBytes,
      mime: params.mime,
    })
    const pdfPath = path.join(tmpDir, "source.pdf")
    writeFileSync(pdfPath, await readStreamToBuffer(stream))
    if (deps.pdf.extractPageWordLayout) {
      const layout = await deps.pdf.extractPageWordLayout(pdfPath, params.pageNo)
      if (!layout) return { words: null, bboxPageDimensions: null }
      return {
        words: layout.words,
        bboxPageDimensions: { widthPt: layout.widthPt, heightPt: layout.heightPt },
      }
    }
    if (deps.pdf.extractPageWordBoxes) {
      const words = await deps.pdf.extractPageWordBoxes(pdfPath, params.pageNo)
      return { words, bboxPageDimensions: null }
    }
    return { words: null, bboxPageDimensions: null }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function loadPageWordData(
  deps: SpanGeometryDeps,
  params: {
    readonly workspaceId: Id<"ws">
    readonly scope: WorkspaceScope
    readonly documentVersionId: string
    readonly pageNo: number
    readonly expectedTextSha256: string
  },
): Promise<LoadedPageWordData | null> {
  const row = readStoredPageGeometryRow(deps.writer, params)
  if (!row || row.text_sha256 !== params.expectedTextSha256) return null

  const rawPageText = deps.blobs
    ? await readOptionalBlobText(deps.blobs, params.scope, {
        sha256: row.text_sha256,
        sizeBytes: row.text_size_bytes,
        mime: row.text_mime,
      })
    : null
  const extracted = await extractWordBoxesForPdfBlob(deps, params.scope, {
    pdfSha256: row.pdf_sha256,
    sizeBytes: row.pdf_size_bytes,
    mime: row.pdf_mime,
    pageNo: params.pageNo,
  })
  return {
    widthPt: row.width_pt,
    heightPt: row.height_pt,
    rotation: row.rotation,
    rawPageText,
    wordBoxes: extracted.words,
    bboxPageDimensions: extracted.bboxPageDimensions,
  }
}

export async function resolveSingleSpanHighlight(
  deps: SpanGeometryDeps,
  params: {
    readonly workspaceId: Id<"ws">
    readonly scope: WorkspaceScope
    readonly span: ResolvedQuoteSpan
    readonly pageCache?: Map<string, LoadedPageWordData | null>
  },
): Promise<ReleasedSpanHighlight> {
  const { span } = params
  const cacheKey = `${span.documentVersionId}|${String(span.pageNo)}|${span.textSha256}`
  let loaded = params.pageCache?.get(cacheKey)
  if (loaded === undefined) {
    loaded = await loadPageWordData(deps, {
      workspaceId: params.workspaceId,
      scope: params.scope,
      documentVersionId: span.documentVersionId,
      pageNo: span.pageNo,
      expectedTextSha256: span.textSha256,
    })
    params.pageCache?.set(cacheKey, loaded)
  }
  if (!loaded) {
    return {
      status: "quote_only",
      boxes: [],
      pageWidthPt: null,
      pageHeightPt: null,
      rotation: 0,
      reason: "missing_word_boxes",
    }
  }
  return mapQuoteToWordBoxes({
    quote: span.quote,
    spanText: span.spanText,
    localNormStart: span.localNormStart,
    localNormEnd: span.localNormEnd,
    origStart: span.origStart,
    origEnd: span.origEnd,
    rawPageText: loaded.rawPageText,
    wordBoxes: loaded.wordBoxes,
    pageMeta: {
      widthPt: loaded.widthPt,
      heightPt: loaded.heightPt,
      rotation: loaded.rotation,
      bboxPageDimensions: loaded.bboxPageDimensions,
    },
  })
}

export async function resolveSpanHighlightsForVerifiedDraft(
  deps: SpanGeometryDeps,
  params: {
    readonly workspaceId: Id<"ws">
    readonly scope: WorkspaceScope
    readonly verified: VerifiedDraft
  },
): Promise<ReadonlyMap<string, ReleasedSpanHighlight>> {
  const results = new Map<string, ReleasedSpanHighlight>()
  const pageCache = new Map<string, LoadedPageWordData | null>()
  for (const entry of params.verified.sentences) {
    if (!entry.verdict.ok || entry.sentence.kind !== "quote" || !entry.resolvedSpan) continue
    const span = entry.resolvedSpan
    const key = `${span.spanId}|${String(span.normStart)}:${String(span.normEnd)}`
    if (results.has(key)) continue
    const highlight = await resolveSingleSpanHighlight(deps, {
      workspaceId: params.workspaceId,
      scope: params.scope,
      span,
      pageCache,
    })
    results.set(key, highlight)
  }
  return results
}
