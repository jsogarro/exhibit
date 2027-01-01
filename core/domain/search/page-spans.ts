import type { Hasher, Id } from "../ids"
import { scanForInjection } from "../security/injection-scanner"
import {
  mapNormalizedRangeToOriginal,
  normalizePageTextWithMap,
  sliceOffsetMap,
  type NormalizedPageText,
  type PageSpanOffsetRun,
} from "./page-text-norm"

export {
  mapNormalizedRangeToOriginal,
  normalizePageTextWithMap,
  sliceOffsetMap,
  type NormalizedPageText,
  type PageSpanOffsetRun,
}

export const PAGE_SPAN_TARGET_CHARS = 900
export const PAGE_SPAN_MAX_CHARS = 1_200
export const PAGE_SPAN_OVERLAP_CHARS = 150
export const PAGE_SPAN_MAX_SPANS = 64

export type PageTextState = "indexed" | "blank" | "scan_no_text" | "missing_text" | "failed_import"

export interface BuiltPageSpan {
  readonly spanId: string
  readonly workspaceId: Id<"ws">
  readonly corpusId: string
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly pageNo: number
  readonly spanIndex: number
  readonly textSha256: string
  readonly normStart: number
  readonly normEnd: number
  readonly origStart: number
  readonly origEnd: number
  readonly offsetMap: readonly PageSpanOffsetRun[]
  readonly text: string
  readonly injectionSuspect: boolean
}

export interface ChunkPageTextInput {
  readonly hasher: Hasher
  readonly workspaceId: Id<"ws">
  readonly corpusId: string
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly pageNo: number
  readonly textSha256: string
  readonly rawText: string
  readonly targetChars?: number
  readonly maxChars?: number
  readonly overlapChars?: number
  readonly maxSpans?: number
}

export function makePageSpanId(
  hasher: Hasher,
  key: {
    readonly workspaceId: string
    readonly documentVersionId: string
    readonly pageNo: number
    readonly textSha256: string
    readonly normStart: number
    readonly normEnd: number
  },
): string {
  const raw = `${key.workspaceId}|${key.documentVersionId}|${String(key.pageNo)}|${key.textSha256}|${String(key.normStart)}:${String(key.normEnd)}`
  return `pspn_${hasher.sha256(raw).slice(0, 26)}`
}

export function classifyPageTextState(
  page: { readonly status: string; readonly hasText: boolean; readonly textSha256: string | null },
  rawText: string | null,
): PageTextState {
  if (page.status === "blank") return "blank"
  if (page.status !== "ok" && page.status !== "partial") return "failed_import"
  if (!page.textSha256 && !page.hasText) return "scan_no_text"
  if (!page.textSha256 || rawText === null) return "missing_text"
  const norm = normalizePageTextWithMap(rawText)
  if (norm.normalizedText.length === 0) return page.hasText ? "missing_text" : "scan_no_text"
  return "indexed"
}

function findChunkEnd(text: string, start: number, limits: { readonly target: number; readonly max: number }): number {
  if (text.length - start <= limits.max) return text.length
  const hardEnd = Math.min(text.length, start + limits.max)
  const minSentenceEnd = start + Math.floor(limits.target * 0.6)
  for (let i = Math.min(hardEnd - 1, start + limits.target); i >= minSentenceEnd; i -= 1) {
    const ch = text[i]
    if ((ch === "." || ch === "?" || ch === "!") && (i + 1 >= text.length || text[i + 1] === " ")) {
      return i + 1
    }
  }
  const lastSpace = text.lastIndexOf(" ", hardEnd)
  return lastSpace > start + Math.floor(limits.target * 0.5) ? lastSpace : hardEnd
}

function advanceStart(
  text: string,
  bounds: { readonly prevStart: number; readonly prevEnd: number; readonly overlap: number },
): number {
  const rawNext = Math.max(bounds.prevStart + 1, bounds.prevEnd - bounds.overlap)
  if (rawNext >= text.length) return text.length
  const spaceIdx = text.indexOf(" ", rawNext)
  const next = spaceIdx !== -1 && spaceIdx < bounds.prevEnd ? spaceIdx + 1 : rawNext
  return next <= bounds.prevStart ? bounds.prevEnd : next
}

function buildSingleSpan(
  params: ChunkPageTextInput,
  ctx: {
    readonly normalizedText: string
    readonly segments: readonly PageSpanOffsetRun[]
    readonly start: number
    readonly end: number
    readonly spanIndex: number
  },
): BuiltPageSpan {
  const offsetMap = sliceOffsetMap(ctx.segments, { normStart: ctx.start, normEnd: ctx.end })
  const orig = mapNormalizedRangeToOriginal(offsetMap, { normStart: ctx.start, normEnd: ctx.end })
  const origStart = orig?.origStart ?? 0
  const origEnd = orig?.origEnd ?? params.rawText.length
  const text = ctx.normalizedText.slice(ctx.start, ctx.end)
  const rawSlice = params.rawText.slice(origStart, origEnd)
  const spanId = makePageSpanId(params.hasher, {
    workspaceId: params.workspaceId,
    documentVersionId: params.documentVersionId,
    pageNo: params.pageNo,
    textSha256: params.textSha256,
    normStart: ctx.start,
    normEnd: ctx.end,
  })
  return {
    spanId,
    workspaceId: params.workspaceId,
    corpusId: params.corpusId,
    documentId: params.documentId,
    documentVersionId: params.documentVersionId,
    pageNo: params.pageNo,
    spanIndex: ctx.spanIndex,
    textSha256: params.textSha256,
    normStart: ctx.start,
    normEnd: ctx.end,
    origStart,
    origEnd,
    offsetMap,
    text,
    injectionSuspect: scanForInjection(text).suspect || scanForInjection(rawSlice).suspect,
  }
}

function trimSpanBounds(text: string, rawStart: number, rawEnd: number): { readonly start: number; readonly end: number } {
  let start = rawStart
  let end = rawEnd
  while (start < text.length && text[start] === " ") start += 1
  while (end > start && text[end - 1] === " ") end -= 1
  return { start, end }
}

export function chunkPageTextSpans(params: ChunkPageTextInput): readonly BuiltPageSpan[] {
  const { normalizedText, segments } = normalizePageTextWithMap(params.rawText)
  if (normalizedText.length === 0) return []

  const target = Math.max(100, params.targetChars ?? PAGE_SPAN_TARGET_CHARS)
  const max = Math.max(target, params.maxChars ?? PAGE_SPAN_MAX_CHARS)
  const overlap = Math.min(Math.floor(target / 2), Math.max(0, params.overlapChars ?? PAGE_SPAN_OVERLAP_CHARS))
  const maxSpans = Math.max(1, params.maxSpans ?? PAGE_SPAN_MAX_SPANS)

  const spans: BuiltPageSpan[] = []
  let cursor = 0
  while (cursor < normalizedText.length && spans.length < maxSpans) {
    const rawEnd = findChunkEnd(normalizedText, cursor, { target, max })
    const { start, end } = trimSpanBounds(normalizedText, cursor, rawEnd)
    if (end <= start) break
    spans.push(buildSingleSpan(params, { normalizedText, segments, start, end, spanIndex: spans.length }))
    if (end >= normalizedText.length) break
    cursor = advanceStart(normalizedText, { prevStart: start, prevEnd: end, overlap })
  }
  return spans
}
