import type { PageWordBox } from "../extraction/stage1/tables"
import type { ExhibitBox } from "./exhibits"
import type { ReleasedSpanHighlight, SpanHighlightFallbackReason } from "./release"

export interface SpanGeometryPageMeta {
  readonly widthPt: number | null
  readonly heightPt: number | null
  readonly rotation: number
  readonly bboxPageDimensions?: { readonly widthPt: number; readonly heightPt: number } | null
}

export interface MapQuoteToWordBoxesInput {
  readonly quote: string
  readonly spanText: string
  readonly localNormStart: number
  readonly localNormEnd: number
  readonly origStart: number | null
  readonly origEnd: number | null
  readonly rawPageText: string | null
  readonly wordBoxes: readonly PageWordBox[] | null
  readonly pageMeta: SpanGeometryPageMeta
}

interface StreamToken {
  readonly token: string
  readonly box: PageWordBox
  readonly charOffset: number
}

interface CandidateMatch {
  readonly startIdx: number
  readonly endIdx: number
  readonly contextScore: number
  readonly relOffset: number
}

const CARDINAL_ROTATIONS = new Set([0, 90, 180, 270])
const ASPECT_TOLERANCE = 0.05
const CONTEXT_WINDOW_TOKENS = 6
const LINE_Y_TOL = 0.012
const OFFSET_CONSISTENCY_MAX = 0.35
const OFFSET_UNIQUE_MAX_ERR = 0.15
const OFFSET_UNIQUE_MIN_GAP = 0.15

const normalizeWordToken = (raw: string): string =>
  raw.normalize("NFKC").toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")

const tokenizeText = (text: string): readonly string[] =>
  text.split(/\s+/).map(normalizeWordToken).filter((tok) => tok.length > 0)

function isValidBox(b: PageWordBox): boolean {
  return [b.x, b.y, b.w, b.h].every(Number.isFinite) && b.w > 0 && b.h > 0 && b.x >= -0.02 && b.y >= -0.02 && b.x + b.w <= 1.02 && b.y + b.h <= 1.02
}

const quoteOnly = (
  pageMeta: SpanGeometryPageMeta,
  rotation: number,
  reason: SpanHighlightFallbackReason,
): ReleasedSpanHighlight => ({
  status: "quote_only", boxes: [], pageWidthPt: pageMeta.widthPt, pageHeightPt: pageMeta.heightPt, rotation, reason,
})

const isPositiveFinite = (n: number | null): n is number => n !== null && Number.isFinite(n) && n > 0

function validateBboxAspect(
  pageMeta: SpanGeometryPageMeta,
  widthPt: number,
  heightPt: number,
): SpanHighlightFallbackReason | null {
  const bboxDim = pageMeta.bboxPageDimensions
  if (!bboxDim) return null
  if (!isPositiveFinite(bboxDim.widthPt) || !isPositiveFinite(bboxDim.heightPt)) return "missing_dimensions"
  const expectedAspect = widthPt / heightPt
  const actualAspect = bboxDim.widthPt / bboxDim.heightPt
  return Math.abs(expectedAspect - actualAspect) / Math.max(expectedAspect, actualAspect) > ASPECT_TOLERANCE
    ? "unsupported_rotation"
    : null
}

function validateDimensions(pageMeta: SpanGeometryPageMeta, rotation: number): SpanHighlightFallbackReason | null {
  const invalidExplicit =
    (pageMeta.widthPt !== null && !isPositiveFinite(pageMeta.widthPt)) ||
    (pageMeta.heightPt !== null && !isPositiveFinite(pageMeta.heightPt))
  if (invalidExplicit) return "missing_dimensions"
  const hasDims = isPositiveFinite(pageMeta.widthPt) && isPositiveFinite(pageMeta.heightPt)
  if (rotation !== 0 && !hasDims) return "missing_dimensions"
  return hasDims ? validateBboxAspect(pageMeta, pageMeta.widthPt, pageMeta.heightPt) : null
}

function validatePageGeometry(
  pageMeta: SpanGeometryPageMeta,
): { readonly rotation: number } | { readonly reason: SpanHighlightFallbackReason } {
  if (!Number.isFinite(pageMeta.rotation)) return { reason: "unsupported_rotation" }
  const rotation = ((pageMeta.rotation % 360) + 360) % 360
  if (!CARDINAL_ROTATIONS.has(rotation)) return { reason: "unsupported_rotation" }
  const dimErr = validateDimensions(pageMeta, rotation)
  return dimErr ? { reason: dimErr } : { rotation }
}

function buildTokenStream(wordBoxes: readonly PageWordBox[]): { readonly tokens: readonly StreamToken[]; readonly totalChars: number } {
  const tokens: StreamToken[] = []
  let cursor = 0
  for (const box of wordBoxes) {
    if (!isValidBox(box)) continue
    const parts = box.text.split(/\s+/).filter((p) => p.length > 0)
    for (const p of parts) {
      const tok = normalizeWordToken(p)
      if (tok.length > 0) {
        tokens.push({ token: tok, box, charOffset: cursor })
      }
      cursor += p.length + 1
    }
  }
  return { tokens, totalChars: Math.max(1, cursor) }
}

function findMatchIndices(stream: readonly StreamToken[], queryTokens: readonly string[]): readonly number[] {
  const matches: number[] = []
  const qLen = queryTokens.length
  if (qLen === 0 || stream.length < qLen) return matches
  for (let i = 0; i <= stream.length - qLen; i += 1) {
    let ok = true
    for (let j = 0; j < qLen; j += 1) {
      if (stream[i + j].token !== queryTokens[j]) {
        ok = false
        break
      }
    }
    if (ok) matches.push(i)
  }
  return matches
}

function extractContextTokens(input: MapQuoteToWordBoxesInput): {
  readonly left: readonly string[]
  readonly right: readonly string[]
} {
  let leftText = input.spanText.slice(0, Math.max(0, input.localNormStart))
  let rightText = input.spanText.slice(Math.min(input.spanText.length, input.localNormEnd))
  if (leftText.trim().length === 0 && input.rawPageText && input.origStart !== null) {
    leftText = input.rawPageText.slice(0, Math.max(0, input.origStart))
  }
  if (rightText.trim().length === 0 && input.rawPageText && input.origEnd !== null) {
    rightText = input.rawPageText.slice(Math.min(input.rawPageText.length, input.origEnd))
  }
  return {
    left: tokenizeText(leftText).slice(-CONTEXT_WINDOW_TOKENS),
    right: tokenizeText(rightText).slice(0, CONTEXT_WINDOW_TOKENS),
  }
}

function scoreContextAt(
  stream: readonly StreamToken[],
  bounds: { readonly startIdx: number; readonly endIdx: number },
  ctx: { readonly left: readonly string[]; readonly right: readonly string[] },
): number {
  let score = 0
  for (let k = 1; k <= ctx.left.length; k += 1) {
    const idx = bounds.startIdx - k
    if (idx < 0 || stream[idx].token !== ctx.left[ctx.left.length - k]) break
    score += 1
  }
  for (let k = 0; k < ctx.right.length; k += 1) {
    const idx = bounds.endIdx + k
    if (idx >= stream.length || stream[idx].token !== ctx.right[k]) break
    score += 1
  }
  return score
}

function selectUniqueCandidate(
  candidates: readonly CandidateMatch[],
  expectedRelOffset: number | null,
): CandidateMatch | null {
  if (candidates.length === 1) return candidates[0]
  if (candidates.length === 0) return null

  const byContext = [...candidates].toSorted((a, b) => b.contextScore - a.contextScore)
  const top = byContext[0]
  const runnerUp = byContext[1]
  if (top.contextScore >= 1 && top.contextScore > runnerUp.contextScore) {
    if (expectedRelOffset === null || Math.abs(top.relOffset - expectedRelOffset) <= OFFSET_CONSISTENCY_MAX) {
      return top
    }
    return null
  }
  if (expectedRelOffset === null) return null

  const tiedTop = candidates.filter((c) => c.contextScore === top.contextScore)
  const byOffset = [...tiedTop].toSorted(
    (a, b) => Math.abs(a.relOffset - expectedRelOffset) - Math.abs(b.relOffset - expectedRelOffset),
  )
  const bestErr = Math.abs(byOffset[0].relOffset - expectedRelOffset)
  const nextErr = Math.abs(byOffset[1].relOffset - expectedRelOffset)
  return bestErr <= OFFSET_UNIQUE_MAX_ERR && nextErr - bestErr >= OFFSET_UNIQUE_MIN_GAP ? byOffset[0] : null
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n))
}

function mergeLineBoxes(boxes: readonly PageWordBox[]): readonly ExhibitBox[] {
  const lines: PageWordBox[][] = []
  for (const box of boxes) {
    const cy = box.y + box.h / 2
    const target = lines.find((ln) => {
      const avgCy = ln.reduce((s, b) => s + b.y + b.h / 2, 0) / ln.length
      const avgH = ln.reduce((s, b) => s + b.h, 0) / ln.length
      return Math.abs(cy - avgCy) <= Math.max(LINE_Y_TOL, avgH * 0.6)
    })
    if (target) target.push(box)
    else lines.push([box])
  }
  return lines.map((ln) => {
    const x0 = clamp01(Math.min(...ln.map((b) => b.x)))
    const y0 = clamp01(Math.min(...ln.map((b) => b.y)))
    const x1 = clamp01(Math.max(...ln.map((b) => b.x + b.w)))
    const y1 = clamp01(Math.max(...ln.map((b) => b.y + b.h)))
    return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) }
  })
}

export function mapQuoteToWordBoxes(input: MapQuoteToWordBoxesInput): ReleasedSpanHighlight {
  const geo = validatePageGeometry(input.pageMeta)
  if ("reason" in geo) {
    const safeRot = Number.isFinite(input.pageMeta.rotation) ? ((input.pageMeta.rotation % 360) + 360) % 360 : 0
    return quoteOnly(input.pageMeta, safeRot, geo.reason)
  }
  if (!input.wordBoxes || input.wordBoxes.length === 0) {
    return quoteOnly(input.pageMeta, geo.rotation, "missing_word_boxes")
  }

  const queryTokens = tokenizeText(input.quote)
  const { tokens, totalChars } = buildTokenStream(input.wordBoxes)
  const matchStarts = findMatchIndices(tokens, queryTokens)
  if (matchStarts.length === 0) {
    return quoteOnly(input.pageMeta, geo.rotation, "no_word_match")
  }

  const ctx = extractContextTokens(input)
  const expectedRelOffset =
    input.rawPageText && input.rawPageText.length > 0 && input.origStart !== null
      ? input.origStart / input.rawPageText.length
      : null

  const candidates: CandidateMatch[] = matchStarts.map((startIdx) => {
    const endIdx = startIdx + queryTokens.length
    return {
      startIdx,
      endIdx,
      contextScore: scoreContextAt(tokens, { startIdx, endIdx }, ctx),
      relOffset: tokens[startIdx].charOffset / totalChars,
    }
  })

  const chosen = selectUniqueCandidate(candidates, expectedRelOffset)
  if (!chosen) {
    return quoteOnly(input.pageMeta, geo.rotation, "ambiguous_match")
  }

  const matchedBoxes = tokens.slice(chosen.startIdx, chosen.endIdx).map((t) => t.box)
  return {
    status: "mapped",
    boxes: mergeLineBoxes(matchedBoxes),
    pageWidthPt: input.pageMeta.widthPt,
    pageHeightPt: input.pageMeta.heightPt,
    rotation: geo.rotation,
  }
}
