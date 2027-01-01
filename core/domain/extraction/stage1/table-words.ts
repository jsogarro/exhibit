import { toBox } from "./parse"
import type { BoundingBox, DetectedItem } from "./prompt"

export interface PageWordBox extends BoundingBox {
  readonly text: string
}

export interface PageWordLayout {
  readonly widthPt: number
  readonly heightPt: number
  readonly words: readonly PageWordBox[]
}

export const BOX_WORD_PAD = 0.01
const FULL_PAGE_BOX_EDGE = 0.95
const MIN_LINE_Y_TOL = 0.003
const LINE_Y_HEIGHT_FRAC = 0.55
const MIN_COL_GAP = 0.012
const COL_GAP_HEIGHT_MULT = 1.5
const MIN_MULTI_COL_LINES = 2
const MIN_TOC_LINE_FRAC = 0.7
const TOC_RIGHT_EDGE_FRAC = 0.55
const NUM_COL_CLUSTER_TOL = 0.025
const NUM_COL_ALIGN_TOL = 0.03

const PAGE_TAG_RE = /<page\b[^>]*\bwidth="([\d.-]+)"[^>]*\bheight="([\d.-]+)"[^>]*>([\s\S]*?)<\/page>/
const WORD_TAG_RE =
  /<word\b[^>]*\bxMin="([\d.-]+)"[^>]*\byMin="([\d.-]+)"[^>]*\bxMax="([\d.-]+)"[^>]*\byMax="([\d.-]+)"[^>]*>([^<]*)<\/word>/g
const STRICT_NUM_RE =
  /^(?:(?:US|C|A|S|HK)?[$€£¥])?[+\-(]*\d[\d,]*(?:\.\d+)?(?:%|bps?|bp|x|[KMBT])?[)*†‡]*$/i
const PLACEHOLDER_CELLS = new Set(["—", "–", "-", "n.a.", "n/a", "nm", "n.m.", "..", "..."])
const CURRENCY_PREFIXES = new Set(["$", "€", "£", "¥", "US$"])
const VALUE_SUFFIXES = new Set(["%", "bp", "bps", "x", "M", "B", "T", "K", "(1)", "(2)", "(3)"])
const PAGE_NUM_RE = /^\d{1,3}$/
const TOC_FORBIDDEN_RE =
  /[$€£¥%]|\b(?:in\s+(?:millions|billions|thousands)|total|subtotal|percent|bps?)\b/i
const NEW_TABLE_HEADER_RE =
  /\b(?:in\s+(?:millions|billions|thousands)|(?:as\s+of|at)\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|(?:year|years|months?|quarter)\s+ended|table\s+\d)\b/i
const INTERVENING_BREAK_RE = /^(?:source|note|notes|footnote|table\s+\d|figure\s+\d|annex\s+table)\b/i

function decodeXmlEntities(raw: string): string {
  return raw
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
}

export function extractBboxPageLayout(bboxHtml: string): PageWordLayout | null {
  const pageMatch = PAGE_TAG_RE.exec(bboxHtml)
  if (!pageMatch) return null
  const pageW = Number(pageMatch[1])
  const pageH = Number(pageMatch[2])
  if (!Number.isFinite(pageW) || !Number.isFinite(pageH) || pageW <= 0 || pageH <= 0) return null
  const words: PageWordBox[] = []
  for (const match of pageMatch[3].matchAll(WORD_TAG_RE)) {
    const [x0, y0, x1, y1] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
    if (![x0, y0, x1, y1].every(Number.isFinite)) continue
    words.push({
      x: x0 / pageW,
      y: y0 / pageH,
      w: (x1 - x0) / pageW,
      h: (y1 - y0) / pageH,
      text: decodeXmlEntities(match[5]),
    })
  }
  return { widthPt: pageW, heightPt: pageH, words }
}

export function extractBboxWords(bboxHtml: string): readonly PageWordBox[] | null {
  return extractBboxPageLayout(bboxHtml)?.words ?? null
}

export function isFullPageBox(box: BoundingBox): boolean {
  return box.w >= FULL_PAGE_BOX_EDGE && box.h >= FULL_PAGE_BOX_EDGE
}

function wordsInBox(pageWords: readonly PageWordBox[], box: BoundingBox, pad: number = BOX_WORD_PAD): PageWordBox[] {
  const [x0, y0, x1, y1] = [box.x - pad, box.y - pad, box.x + box.w + pad, box.y + box.h + pad]
  return pageWords.filter((w) => {
    const [cx, cy] = [w.x + w.w / 2, w.y + w.h / 2]
    return cx >= x0 && cx <= x1 && cy >= y0 && cy <= y1
  })
}

function groupIntoLines(words: readonly PageWordBox[]): PageWordBox[][] {
  if (words.length === 0) return []
  const sorted = words.toSorted((a, b) => a.y + a.h / 2 - (b.y + b.h / 2))
  const lines: PageWordBox[][] = [[sorted[0]]]
  for (let i = 1; i < sorted.length; i += 1) {
    const word = sorted[i]
    const prev = lines[lines.length - 1]
    const prevCy = prev.reduce((sum, p) => sum + p.y + p.h / 2, 0) / prev.length
    const prevH = prev.reduce((sum, p) => sum + p.h, 0) / prev.length
    const tol = Math.max(MIN_LINE_Y_TOL, LINE_Y_HEIGHT_FRAC * Math.min(word.h, prevH))
    if (Math.abs(word.y + word.h / 2 - prevCy) <= tol) prev.push(word)
    else lines.push([word])
  }
  for (const line of lines) line.sort((a, b) => a.x - b.x)
  return lines
}

function splitLineSegments(line: readonly PageWordBox[]): PageWordBox[][] {
  if (line.length === 0) return []
  const heights = line.map((w) => w.h).toSorted((a, b) => a - b)
  const medianH = heights[Math.floor(heights.length / 2)]
  const gapThresh = Math.max(MIN_COL_GAP, COL_GAP_HEIGHT_MULT * medianH)
  const segments: PageWordBox[][] = [[line[0]]]
  for (let i = 1; i < line.length; i += 1) {
    const prevSeg = segments[segments.length - 1]
    const prevWord = prevSeg[prevSeg.length - 1]
    if (line[i].x - (prevWord.x + prevWord.w) > gapThresh) segments.push([line[i]])
    else prevSeg.push(line[i])
  }
  return segments
}

function isNumericCell(segment: readonly PageWordBox[]): boolean {
  if (segment.length === 1) {
    const token = segment[0].text
    return STRICT_NUM_RE.test(token) || PLACEHOLDER_CELLS.has(token.toLowerCase())
  }
  if (segment.length === 2) {
    const [first, second] = [segment[0].text, segment[1].text]
    return (
      (CURRENCY_PREFIXES.has(first) && STRICT_NUM_RE.test(second)) ||
      (STRICT_NUM_RE.test(first) && VALUE_SUFFIXES.has(second))
    )
  }
  return false
}

function countMultiColLines(lines: readonly (readonly PageWordBox[])[]): number {
  let count = 0
  for (const line of lines) {
    if (splitLineSegments(line).length >= 2) count += 1
  }
  return count
}

export function isTabularBox(pageWords: readonly PageWordBox[], box: BoundingBox): boolean {
  if (isFullPageBox(box)) return true
  const words = wordsInBox(pageWords, box)
  if (words.length === 0) return true
  return countMultiColLines(groupIntoLines(words)) >= MIN_MULTI_COL_LINES
}

function extractTocPageNumber(segs: readonly (readonly PageWordBox[])[], rightCutoff: number): number | null {
  const lastSeg = segs[segs.length - 1]
  if (lastSeg.length !== 1 || !PAGE_NUM_RE.test(lastSeg[0].text) || lastSeg[0].x < rightCutoff) return null
  if (segs.slice(0, -1).some(isNumericCell)) return null
  return Number(lastSeg[0].text)
}

function isMostlyNonDecreasing(values: readonly number[]): boolean {
  let decreases = 0
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < values[i - 1]) decreases += 1
  }
  return decreases <= Math.max(1, Math.floor(values.length / 6))
}

function isTocTable(lines: readonly (readonly PageWordBox[])[], box: BoundingBox): boolean {
  const fullText = lines.map((ln) => ln.map((w) => w.text).join(" ")).join(" ")
  if (TOC_FORBIDDEN_RE.test(fullText)) return false

  let multiColCount = 0
  const pageNums: number[] = []
  const rightCutoff = box.x + box.w * TOC_RIGHT_EDGE_FRAC
  for (const line of lines) {
    const segs = splitLineSegments(line)
    if (segs.length < 2) continue
    multiColCount += 1
    const pageNum = extractTocPageNumber(segs, rightCutoff)
    if (pageNum !== null) pageNums.push(pageNum)
  }
  if (multiColCount < MIN_MULTI_COL_LINES || pageNums.length < MIN_MULTI_COL_LINES) return false
  if (pageNums.length / multiColCount < MIN_TOC_LINE_FRAC) return false
  return isMostlyNonDecreasing(pageNums)
}

function isProseOrTocBox(pageWords: readonly PageWordBox[], box: BoundingBox): boolean {
  if (isFullPageBox(box)) return false
  const words = wordsInBox(pageWords, box)
  if (words.length === 0) return false
  const lines = groupIntoLines(words)
  if (countMultiColLines(lines) < MIN_MULTI_COL_LINES) return true
  return isTocTable(lines, box)
}

export function filterProseTables(
  items: readonly DetectedItem[],
  wordBoxes: readonly PageWordBox[] | null,
): { readonly items: readonly DetectedItem[]; readonly dropped: number } {
  if (wordBoxes === null) return { items, dropped: 0 }
  const kept: DetectedItem[] = []
  let dropped = 0
  for (const item of items) {
    if (item.kind !== "table") {
      kept.push(item)
      continue
    }
    const box = toBox(item.box_2d)
    if (box !== null && isProseOrTocBox(wordBoxes, box)) dropped += 1
    else kept.push(item)
  }
  return { items: kept, dropped }
}

export function hasInterveningBreak(
  pageWords: readonly PageWordBox[],
  a: BoundingBox,
  b: BoundingBox,
): boolean {
  const [y0, y1] = [a.y + a.h, b.y]
  if (y1 <= y0) return false
  const [x0, x1] = [Math.min(a.x, b.x), Math.max(a.x + a.w, b.x + b.w)]
  const between = pageWords.filter((w) => {
    const [cx, cy] = [w.x + w.w / 2, w.y + w.h / 2]
    return cx >= x0 && cx <= x1 && cy > y0 && cy < y1
  })
  const lines = groupIntoLines(between)
  if (lines.length === 0) return false
  if (lines.length > 1) return true
  const text = lines[0].map((w) => w.text).join(" ")
  if (INTERVENING_BREAK_RE.test(text)) return true
  return splitLineSegments(lines[0]).length === 1 && lines[0].length >= 8 && text.endsWith(".")
}

export function hasNewTableHeader(pageWords: readonly PageWordBox[], box: BoundingBox): boolean {
  const lines = groupIntoLines(wordsInBox(pageWords, box))
  if (lines.length === 0) return false
  return NEW_TABLE_HEADER_RE.test(lines.slice(0, 2).flat().map((w) => w.text).join(" "))
}

export function startsWithDataRow(pageWords: readonly PageWordBox[], box: BoundingBox): boolean {
  const lines = groupIntoLines(wordsInBox(pageWords, box))
  return lines.slice(0, 2).some((line) => {
    const segs = splitLineSegments(line)
    return segs.length >= 2 && segs.some(isNumericCell)
  })
}

function collectNumericRightEdges(pageWords: readonly PageWordBox[], box: BoundingBox): number[] {
  const xs: number[] = []
  for (const line of groupIntoLines(wordsInBox(pageWords, box))) {
    for (const seg of splitLineSegments(line)) {
      if (isNumericCell(seg)) {
        const last = seg[seg.length - 1]
        xs.push(last.x + last.w)
      }
    }
  }
  return xs.toSorted((u, v) => u - v)
}

export function numericColumnRightEdges(
  pageWords: readonly PageWordBox[],
  box: BoundingBox,
  minHits: number,
): number[] {
  const xs = collectNumericRightEdges(pageWords, box)
  if (xs.length === 0) return []
  const clusters: number[][] = [[xs[0]]]
  for (let i = 1; i < xs.length; i += 1) {
    const last = clusters[clusters.length - 1]
    if (Math.abs(xs[i] - last[last.length - 1]) <= NUM_COL_CLUSTER_TOL) last.push(xs[i])
    else clusters.push([xs[i]])
  }
  return clusters
    .filter((c) => c.length >= minHits)
    .map((c) => c.reduce((sum, val) => sum + val, 0) / c.length)
}

export function columnAlignmentScore(colsA: readonly number[], colsB: readonly number[]): number {
  if (colsA.length === 0 || colsB.length === 0) return 0
  let matched = 0
  for (const ca of colsA) {
    if (colsB.some((cb) => Math.abs(ca - cb) <= NUM_COL_ALIGN_TOL)) matched += 1
  }
  return matched / Math.max(colsA.length, colsB.length)
}
