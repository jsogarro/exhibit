import { z } from "zod"

import {
  CROP_PAD,
  PAGE_TEXT_CAP,
  RENDER_DPI,
  type BoundingBox,
  type DetectedItem,
  type PageSize,
  type RawModelResponse,
  type ResponseStatus,
} from "./prompt"

// Ported from d816987:lib/ingest/parse.ts:15-231 and crop.ts:44-83 (blame-checked: 100% owner)
const MAX_ITEMS = 20
const MAX_KEY_FIGURES = 5
const MAX_KEY_FIGURE_LEN = 60
const MAX_LIST_ENTRIES = 30
const SAFETY_REASONS = new Set([
  "SAFETY", "IMAGE_SAFETY", "RECITATION", "IMAGE_RECITATION",
  "BLOCKLIST", "PROHIBITED_CONTENT", "IMAGE_PROHIBITED_CONTENT", "SPII",
])
const NON_DATA_TITLES = new Set([
  "table of contents", "contents", "index",
  "list of figures", "list of tables", "list of figures and tables", "figures and tables",
])
const CALLOUT_LEAD_PREFIX_RE = /^(?:(?:a\s+)?record|more than|over|nearly|about|approximately|up to|at least)\s+(?:of\s+)?/i
const CALLOUT_CURRENCY_RE = /^(?:(?:US|C|A|S|HK)\s*)?[$€£¥]\s*\d/i
const CALLOUT_RANK_RE = /^(?:#\d+|no\.\s*\d+|top\s+\d+)\b/i
const CALLOUT_NUMBER_UNIT_RE = /^\d[\d,.]*(?:%|[kmbt](?![a-z])|\+(?![a-z0-9])|\s+(?:thousand|million|billion|trillion)\b|\s+in\s+\d+\b)/i
const CALLOUT_INLINE_CURRENCY_RE = /(?:^|[\s(])(?:(?:US|C|A|S|HK)\s*)?[$€£¥]\s*\d/
const CALLOUT_INLINE_STAT_RE = /(?:\b\d[\d,.]*%|\b\d[\d,.]*\+(?![a-z0-9])|#\d+\b|\bno\.\s*\d+\b|\b\d[\d,.]*\s+(?:thousand|million|billion|trillion)\b|\b\d+\s+in\s+\d+\b)/i
const CALLOUT_INLINE_UPPER_SCALE_RE = /\b\d[\d,.]*[KMBT](?![A-Za-z])/
const NESTED_TABLE_TOLERANCE = 0.015
const FULL_PAGE_BOX_EDGE = 0.95
const MIN_NESTED_OVERLAP = 0.5

export interface ParseWarning {
  readonly ordinal: number
  readonly reason: string
  readonly message: string
}

export interface ParseDetectionsResult {
  readonly items: readonly DetectedItem[]
  readonly dropped: number
  readonly warnings: readonly ParseWarning[]
}

function isWhitespaceControl(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d
}

function isStrippedControlOrZw(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x7f ||
    (code >= 0x200b && code <= 0x200d) ||
    code === 0x2060 ||
    code === 0xfeff
  )
}

export function cleanText(value: string): string {
  let out = ""
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (isWhitespaceControl(code)) {
      out += " "
    } else if (!isStrippedControlOrZw(code)) {
      out += value[i]
    }
  }
  return out.replace(/ {2,}/g, " ").trim()
}

export function isNonDataTitle(title: string): boolean {
  const normalized = cleanText(title)
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .replace(/\s+/g, " ")
  return NON_DATA_TITLES.has(normalized)
}

function hasNonEmptyEntry(values: readonly string[] | undefined): boolean {
  return (values ?? []).some((v) => v.trim().length > 0)
}

function nonEmptyEntries(values: readonly string[] | undefined): string[] {
  const entries: string[] = []
  for (const v of values ?? []) {
    const trimmed = v.trim()
    if (trimmed.length > 0) entries.push(trimmed)
  }
  return entries
}

function stripCalloutLeadPrefixes(text: string): { readonly stripped: string; readonly hadPrefix: boolean } {
  let cur = cleanText(text)
  let hadPrefix = false
  for (let i = 0; i < 3; i += 1) {
    const next = cur.replace(CALLOUT_LEAD_PREFIX_RE, "")
    if (next === cur) break
    hadPrefix = true
    cur = next
  }
  return { stripped: cur, hadPrefix }
}

function isCalloutLeadStart(text: string): boolean {
  const { stripped, hadPrefix } = stripCalloutLeadPrefixes(text)
  if (hadPrefix && /^\d/.test(stripped)) return true
  return (
    CALLOUT_CURRENCY_RE.test(stripped) ||
    CALLOUT_RANK_RE.test(stripped) ||
    CALLOUT_NUMBER_UNIT_RE.test(stripped)
  )
}

function isHeadlineCalloutTitle(title: string): boolean {
  const cleaned = cleanText(title)
  if (isCalloutLeadStart(cleaned)) return true
  return (
    CALLOUT_INLINE_CURRENCY_RE.test(cleaned) ||
    CALLOUT_INLINE_STAT_RE.test(cleaned) ||
    CALLOUT_INLINE_UPPER_SCALE_RE.test(cleaned)
  )
}

function isHeadlineStatPhrase(figure: string): boolean {
  if (!isCalloutLeadStart(figure)) return false
  const { stripped } = stripCalloutLeadPrefixes(figure)
  const remainder = stripped
    .replace(CALLOUT_CURRENCY_RE, "")
    .replace(CALLOUT_RANK_RE, "")
    .replace(CALLOUT_NUMBER_UNIT_RE, "")
    .replace(/^\d[\d,.]*\s*/, "")
  return /[a-z]{3,}/i.test(remainder)
}

function hasPlottedChartStructure(item: DetectedItem): boolean {
  return (
    hasNonEmptyEntry(item.axis_labels) ||
    hasNonEmptyEntry(item.series_names) ||
    hasNonEmptyEntry(item.column_headers) ||
    Boolean(item.time_range?.trim()) ||
    Boolean(item.panel_label?.trim()) ||
    Boolean(item.parent_figure_title?.trim())
  )
}

function isSingleFigureCallout(title: string, figure: string): boolean {
  const cleanedTitle = cleanText(title)
  if (/^[a-z]/.test(cleanedTitle)) return true
  if (isHeadlineStatPhrase(figure)) return true
  const lowerTitle = cleanedTitle.toLowerCase()
  const lowerFig = cleanText(figure).toLowerCase()
  if (lowerFig.length > 0 && (lowerTitle === lowerFig || lowerTitle.startsWith(`${lowerFig} `))) {
    return true
  }
  return isHeadlineCalloutTitle(cleanedTitle)
}

export function isHeadlineCalloutChart(item: DetectedItem): boolean {
  if (item.kind !== "chart") return false
  if (hasPlottedChartStructure(item)) return false
  const figures = nonEmptyEntries(item.key_figures)
  if (figures.length === 1) return isSingleFigureCallout(item.title, figures[0])
  if (figures.length > 1) {
    const lowerTitle = cleanText(item.title).toLowerCase()
    if (isHeadlineCalloutTitle(item.title) && figures.every((fig) => lowerTitle.includes(fig.toLowerCase()))) {
      return true
    }
    return figures.every(isHeadlineStatPhrase)
  }
  return isHeadlineCalloutTitle(item.title)
}

export function isNestedTableBox(inner: BoundingBox, outer: BoundingBox): boolean {
  if (outer.w >= FULL_PAGE_BOX_EDGE && outer.h >= FULL_PAGE_BOX_EDGE) return false
  const innerArea = inner.w * inner.h
  const outerArea = outer.w * outer.h
  if (outerArea <= innerArea) return false
  const ix1 = inner.x + inner.w
  const iy1 = inner.y + inner.h
  const ox1 = outer.x + outer.w
  const oy1 = outer.y + outer.h
  if (
    inner.x < outer.x - NESTED_TABLE_TOLERANCE ||
    inner.y < outer.y - NESTED_TABLE_TOLERANCE ||
    ix1 > ox1 + NESTED_TABLE_TOLERANCE ||
    iy1 > oy1 + NESTED_TABLE_TOLERANCE
  ) {
    return false
  }
  const overlapW = Math.max(0, Math.min(ix1, ox1) - Math.max(inner.x, outer.x))
  const overlapH = Math.max(0, Math.min(iy1, oy1) - Math.max(inner.y, outer.y))
  return (overlapW * overlapH) / innerArea >= MIN_NESTED_OVERLAP
}

export function filterNestedTables(items: readonly DetectedItem[]): {
  readonly items: readonly DetectedItem[]
  readonly dropped: number
} {
  const tableBoxes = items.map((item) => (item.kind === "table" ? toBox(item.box_2d) : null))
  const kept: DetectedItem[] = []
  let dropped = 0
  for (let i = 0; i < items.length; i += 1) {
    const box = tableBoxes[i]
    const nested =
      box !== null &&
      tableBoxes.some((other, j) => j !== i && other !== null && isNestedTableBox(box, other))
    if (nested) {
      dropped += 1
    } else {
      kept.push(items[i])
    }
  }
  return { items: kept, dropped }
}

function cappedString(maxLen: number, minLen = 0) {
  const base = z.string().transform((value) => cleanText(value).slice(0, maxLen))
  return minLen > 0 ? base.pipe(z.string().min(minLen)) : base
}

function optionalNonEmptyCappedString(maxLen: number) {
  return z
    .string()
    .transform((value) => {
      const cleaned = cleanText(value).slice(0, maxLen)
      return cleaned.length > 0 ? cleaned : undefined
    })
    .optional()
}

function cappedStringList(entryMaxLen: number) {
  return z
    .preprocess(
      (value) => (Array.isArray(value) ? value.slice(0, MAX_LIST_ENTRIES) : value),
      z.array(cappedString(entryMaxLen)),
    )
    .optional()
}

const validatedItemSchema = z.object({
  kind: z.enum(["chart", "table"]),
  title: cappedString(200, 1),
  title_printed: z.boolean(),
  summary: cappedString(1000, 1),
  caption: cappedString(500).optional(),
  panel_label: optionalNonEmptyCappedString(40),
  parent_figure_title: optionalNonEmptyCappedString(200),
  axis_labels: cappedStringList(200),
  series_names: cappedStringList(200),
  time_range: cappedString(200).optional(),
  column_headers: cappedStringList(200),
  key_figures: z
    .array(z.string().transform(cleanText))
    .transform((figures) =>
      figures.filter((figure) => figure.length <= MAX_KEY_FIGURE_LEN).slice(0, MAX_KEY_FIGURES),
    )
    .optional(),
  box_2d: z.array(z.number()).nullable(),
})

function clampCoord(value: number): number {
  return Math.min(1000, Math.max(0, value))
}

export function toBox(box2d: readonly number[] | null | undefined): BoundingBox | null {
  if (box2d?.length !== 4) return null
  const [rawYMin, rawXMin, rawYMax, rawXMax] = box2d
  if (![rawYMin, rawXMin, rawYMax, rawXMax].every(Number.isFinite)) return null
  const ymin = clampCoord(rawYMin)
  const xmin = clampCoord(rawXMin)
  const ymax = clampCoord(rawYMax)
  const xmax = clampCoord(rawXMax)
  if (ymax <= ymin || xmax <= xmin) return null
  return { x: xmin / 1000, y: ymin / 1000, w: (xmax - xmin) / 1000, h: (ymax - ymin) / 1000 }
}

export interface RawCandidateInput {
  readonly candidates?: readonly {
    readonly finishReason?: string
    readonly content?: { readonly parts?: readonly { readonly text?: string }[] }
  }[]
  readonly promptFeedback?: { readonly blockReason?: string }
  readonly modelVersion?: string
  readonly usageMetadata?: {
    readonly promptTokenCount?: number
    readonly candidatesTokenCount?: number
    readonly thoughtsTokenCount?: number
  }
}

export function toRaw(response: RawCandidateInput): RawModelResponse {
  const candidate = response.candidates?.[0]
  const parts = candidate?.content?.parts ?? []
  const textParts = parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((part) => part.length > 0)
  const usage = response.usageMetadata
  return {
    text: textParts.length > 0 ? textParts.join("") : undefined,
    finishReason: candidate?.finishReason,
    blockReason: response.promptFeedback?.blockReason,
    modelVersion: response.modelVersion,
    usageMetadata: usage
      ? {
          promptTokenCount: usage.promptTokenCount,
          candidatesTokenCount: usage.candidatesTokenCount,
          thoughtsTokenCount: usage.thoughtsTokenCount,
        }
      : undefined,
  }
}

export function responseStatus(raw: RawModelResponse): ResponseStatus {
  if (raw.blockReason) return "blocked"
  if (raw.finishReason && SAFETY_REASONS.has(raw.finishReason)) return "safety"
  if (raw.finishReason === "MAX_TOKENS") return "truncated"
  if (!raw.text || raw.text.trim().length === 0) return "empty"
  return raw.finishReason === "STOP" ? "ok" : "empty"
}

export function parseDetections(text: string): ParseDetectionsResult {
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { items?: unknown }).items)) {
    throw new Error("Detection payload must be an object with an items array")
  }
  const rawItems = (parsed as { items: unknown[] }).items
  if (rawItems.length > MAX_ITEMS) {
    throw new Error(`Detection payload exceeds maximum of ${String(MAX_ITEMS)} items`)
  }
  const items: DetectedItem[] = []
  const warnings: ParseWarning[] = []
  let dropped = 0
  let invalid = 0

  for (let ordinal = 0; ordinal < rawItems.length; ordinal += 1) {
    const result = validatedItemSchema.safeParse(rawItems[ordinal])
    if (!result.success) {
      dropped += 1
      invalid += 1
      warnings.push({
        ordinal,
        reason: "invalid_detection",
        message: `Dropped malformed detection at item ordinal ${String(ordinal)}`,
      })
      continue
    }
    if (isNonDataTitle(result.data.title) || isHeadlineCalloutChart(result.data)) {
      dropped += 1
      continue
    }
    items.push(result.data)
  }

  const deduped = filterNestedTables(items)
  dropped += deduped.dropped

  if (deduped.items.length === 0 && invalid > 0) {
    throw Object.assign(new Error(`All ${String(invalid)} detected items failed validation`), {
      reason: "rejected",
    })
  }
  return { items: deduped.items, dropped, warnings }
}

function joinNonEmpty(values: readonly (string | undefined)[] | undefined): string {
  return (values ?? []).map((v) => v?.trim() ?? "").filter((v) => v.length > 0).join(", ")
}

export function buildSearchDocument(item: DetectedItem): string {
  return [
    item.title.trim(), item.parent_figure_title?.trim() ?? "", item.panel_label?.trim() ?? "",
    item.caption?.trim() ?? "", joinNonEmpty(item.axis_labels),
    joinNonEmpty(item.series_names), item.time_range?.trim() ?? "", joinNonEmpty(item.column_headers),
    joinNonEmpty(item.key_figures), item.summary.trim(),
  ].filter((value) => value.length > 0).join("\n")
}

export function bm25Text(searchDocument: string, sourceKey: string, pageText: string): string {
  const normalized = sourceKey.replace(/\\/g, "/")
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1).replace(/\.pdf$/i, "")
  const fileWords = baseName.split(/[^A-Za-z0-9]+/).filter((w) => w.length > 0).join(" ")
  const collapsedPage = pageText.replace(/\s+/g, " ").trim().slice(0, PAGE_TEXT_CAP)
  return [searchDocument.trim(), fileWords, collapsedPage].filter((p) => p.length > 0).join("\n")
}

export function keyFiguresJson(item: DetectedItem): string | null {
  const figures = (item.key_figures ?? []).map((f) => f.trim()).filter((f) => f.length > 0).slice(0, MAX_KEY_FIGURES)
  return figures.length > 0 ? JSON.stringify(figures) : null
}

export function cropArgs(box: BoundingBox | null, size: PageSize | undefined, page: number): string[] | null {
  if (!box || !size) return null
  const pageW = Math.round((size.w * RENDER_DPI) / 72)
  const pageH = Math.round((size.h * RENDER_DPI) / 72)
  const x0 = Math.max(0, box.x - CROP_PAD)
  const y0 = Math.max(0, box.y - CROP_PAD)
  const x1 = Math.min(1, box.x + box.w + CROP_PAD)
  const y1 = Math.min(1, box.y + box.h + CROP_PAD)
  const x = Math.round(x0 * pageW)
  const y = Math.round(y0 * pageH)
  const w = Math.min(pageW - x, Math.round((x1 - x0) * pageW))
  const h = Math.min(pageH - y, Math.round((y1 - y0) * pageH))
  if (w <= 0 || h <= 0) return null
  return ["-f", String(page), "-l", String(page), "-x", String(x), "-y", String(y), "-W", String(w), "-H", String(h)]
}
