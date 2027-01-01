import { toBox } from "./parse"
import type { BoundingBox, DetectedItem } from "./prompt"
import {
  BOX_WORD_PAD,
  columnAlignmentScore,
  extractBboxPageLayout,
  extractBboxWords,
  filterProseTables,
  hasInterveningBreak,
  hasNewTableHeader,
  isFullPageBox,
  isTabularBox,
  numericColumnRightEdges,
  startsWithDataRow,
  type PageWordBox,
  type PageWordLayout,
} from "./table-words"

export { extractBboxPageLayout, extractBboxWords, filterProseTables, type PageWordBox, type PageWordLayout }

const DUP_BOX_IOU_MIN = 0.7
const SAME_COL_X_OVERLAP_MIN = 0.8
const SPLIT_GAP_Y_MIN = -0.05
const UNPRINTED_SPLIT_GAP_Y_MAX = 0.02
const SAME_TITLE_SPLIT_GAP_Y_MAX = 0.015
const HEADERLESS_SPLIT_GAP_Y_MAX = 0.012
const MIN_NUM_COL_ALIGN = 0.5
const MAX_SUMMARY_LEN = 1000
const MAX_COLUMN_HEADERS = 30
const MAX_KEY_FIGURES = 5

const EXPLICIT_TABLE_PREFIX_RE = /^(?:annex\s+)?(?:table|exhibit|schedule|panel)\s+[a-z0-9]/i

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

function boxIoU(a: BoundingBox, b: BoundingBox): number {
  const ix0 = Math.max(a.x, b.x)
  const iy0 = Math.max(a.y, b.y)
  const ix1 = Math.min(a.x + a.w, b.x + b.w)
  const iy1 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0)
  if (inter <= 0) return 0
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

function xOverlapRatio(a: BoundingBox, b: BoundingBox): number {
  const inter = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const union = Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x)
  return union > 0 ? inter / union : 0
}

interface IndexedTable {
  readonly origIdx: number
  readonly item: DetectedItem
  readonly box: BoundingBox
}

function matchesHeaderlessContinuation(
  a: IndexedTable,
  b: IndexedTable,
  wordBoxes: readonly PageWordBox[] | null,
): boolean {
  if (wordBoxes === null || !startsWithDataRow(wordBoxes, b.box)) return false
  const colsA = numericColumnRightEdges(wordBoxes, a.box, 2)
  const colsBPrimary = numericColumnRightEdges(wordBoxes, b.box, 2)
  const colsB = colsBPrimary.length > 0 ? colsBPrimary : numericColumnRightEdges(wordBoxes, b.box, 1)
  return columnAlignmentScore(colsA, colsB) >= MIN_NUM_COL_ALIGN
}

function isBlockedByWordsOrTitle(
  a: IndexedTable,
  b: IndexedTable,
  wordBoxes: readonly PageWordBox[] | null,
): boolean {
  if (EXPLICIT_TABLE_PREFIX_RE.test(b.item.title)) return true
  if (wordBoxes === null) return false
  return hasInterveningBreak(wordBoxes, a.box, b.box) || hasNewTableHeader(wordBoxes, b.box)
}

function hasAnyTabularBox(
  a: IndexedTable,
  b: IndexedTable,
  wordBoxes: readonly PageWordBox[] | null,
): boolean {
  return wordBoxes === null || isTabularBox(wordBoxes, a.box) || isTabularBox(wordBoxes, b.box)
}

function canMergeTablePair(
  a: IndexedTable,
  b: IndexedTable,
  wordBoxes: readonly PageWordBox[] | null,
): boolean {
  if (isFullPageBox(a.box) || isFullPageBox(b.box)) return false
  if (!hasAnyTabularBox(a, b, wordBoxes)) return false
  if (boxIoU(a.box, b.box) >= DUP_BOX_IOU_MIN) return true
  if (xOverlapRatio(a.box, b.box) < SAME_COL_X_OVERLAP_MIN) return false

  const gapY = b.box.y - (a.box.y + a.box.h)
  if (gapY < SPLIT_GAP_Y_MIN || gapY > UNPRINTED_SPLIT_GAP_Y_MAX) return false
  if (isBlockedByWordsOrTitle(a, b, wordBoxes)) return false
  if (!b.item.title_printed) return true
  if (gapY <= SAME_TITLE_SPLIT_GAP_Y_MAX && normalizeTitle(a.item.title) === normalizeTitle(b.item.title)) {
    return true
  }
  return gapY <= HEADERLESS_SPLIT_GAP_Y_MAX && matchesHeaderlessContinuation(a, b, wordBoxes)
}

function hasTableBetween(params: {
  readonly ordered: readonly IndexedTable[]
  readonly i: number
  readonly j: number
}): boolean {
  const { ordered, i, j } = params
  const aBox = ordered[i].box
  const bBox = ordered[j].box
  for (let k = i + 1; k < j; k += 1) {
    const mid = ordered[k].box
    if (
      xOverlapRatio(aBox, mid) >= SAME_COL_X_OVERLAP_MIN &&
      mid.y >= aBox.y + aBox.h - BOX_WORD_PAD &&
      mid.y + mid.h <= bBox.y + BOX_WORD_PAD
    ) {
      return true
    }
  }
  return false
}

function dedupeStrings(lists: readonly (readonly string[] | undefined)[], cap: number): string[] | undefined {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    for (const raw of list ?? []) {
      const trimmed = raw.trim()
      if (trimmed.length === 0 || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
      if (out.length >= cap) return out
    }
  }
  return out.length > 0 ? out : undefined
}

function mergeTableGroup(group: readonly IndexedTable[]): DetectedItem {
  if (group.length === 1) return group[0].item
  const lead = group[0].item
  const unionBox2d = [
    Math.min(...group.map((g) => Math.round(g.box.y * 1000))),
    Math.min(...group.map((g) => Math.round(g.box.x * 1000))),
    Math.max(...group.map((g) => Math.round((g.box.y + g.box.h) * 1000))),
    Math.max(...group.map((g) => Math.round((g.box.x + g.box.w) * 1000))),
  ]
  const seenNorm = new Set<string>([normalizeTitle(lead.title)])
  const extraTitles: string[] = []
  for (let i = 1; i < group.length; i += 1) {
    const t = group[i].item.title.trim()
    const norm = normalizeTitle(t)
    if (t.length > 0 && !seenNorm.has(norm)) {
      seenNorm.add(norm)
      extraTitles.push(t)
    }
  }
  const summary =
    extraTitles.length > 0
      ? `${lead.summary} Sections: ${extraTitles.join("; ")}.`.slice(0, MAX_SUMMARY_LEN)
      : lead.summary
  return {
    ...lead,
    summary,
    column_headers: dedupeStrings(group.map((g) => g.item.column_headers), MAX_COLUMN_HEADERS),
    key_figures: dedupeStrings(group.map((g) => g.item.key_figures), MAX_KEY_FIGURES),
    box_2d: unionBox2d,
  }
}

function findRoot(parent: readonly number[], idx: number): number {
  let cur = idx
  while (parent[cur] !== cur) cur = parent[cur]
  return cur
}

function shouldMergeOrderedPair(params: {
  readonly ordered: readonly IndexedTable[]
  readonly i: number
  readonly j: number
  readonly wordBoxes: readonly PageWordBox[] | null
}): boolean {
  const { ordered, i, j, wordBoxes } = params
  if (boxIoU(ordered[i].box, ordered[j].box) < DUP_BOX_IOU_MIN && hasTableBetween({ ordered, i, j })) {
    return false
  }
  return canMergeTablePair(ordered[i], ordered[j], wordBoxes)
}

function unionSplitPairs(
  ordered: readonly IndexedTable[],
  wordBoxes: readonly PageWordBox[] | null,
): number[] {
  const parent = ordered.map((_, idx) => idx)
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      if (!shouldMergeOrderedPair({ ordered, i, j, wordBoxes })) continue
      const ri = findRoot(parent, i)
      const rj = findRoot(parent, j)
      if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj)
    }
  }
  return parent
}

function collectMergedGroups(
  ordered: readonly IndexedTable[],
  parent: number[],
): { readonly mergedByOrigIdx: Map<number, DetectedItem>; readonly droppedOrigIdx: Set<number> } {
  const groups = new Map<number, IndexedTable[]>()
  for (let i = 0; i < ordered.length; i += 1) {
    const root = findRoot(parent, i)
    const list = groups.get(root)
    if (list) list.push(ordered[i])
    else groups.set(root, [ordered[i]])
  }
  const mergedByOrigIdx = new Map<number, DetectedItem>()
  const droppedOrigIdx = new Set<number>()
  for (const group of groups.values()) {
    mergedByOrigIdx.set(group[0].origIdx, mergeTableGroup(group))
    for (let i = 1; i < group.length; i += 1) droppedOrigIdx.add(group[i].origIdx)
  }
  return { mergedByOrigIdx, droppedOrigIdx }
}

export function mergeSplitTables(
  items: readonly DetectedItem[],
  wordBoxes: readonly PageWordBox[] | null,
): { readonly items: readonly DetectedItem[]; readonly merged: number } {
  const indexedTables: IndexedTable[] = []
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].kind !== "table") continue
    const box = toBox(items[i].box_2d)
    if (box !== null) indexedTables.push({ origIdx: i, item: items[i], box })
  }
  if (indexedTables.length < 2) return { items, merged: 0 }

  const ordered = indexedTables.toSorted((a, b) => a.box.y - b.box.y || a.box.x - b.box.x || a.origIdx - b.origIdx)
  const parent = unionSplitPairs(ordered, wordBoxes)
  const { mergedByOrigIdx, droppedOrigIdx } = collectMergedGroups(ordered, parent)

  const out: DetectedItem[] = []
  for (let i = 0; i < items.length; i += 1) {
    if (!droppedOrigIdx.has(i)) out.push(mergedByOrigIdx.get(i) ?? items[i])
  }
  return { items: out, merged: droppedOrigIdx.size }
}

export function refineStage1Tables(
  items: readonly DetectedItem[],
  wordBoxes: readonly PageWordBox[] | null,
): { readonly items: readonly DetectedItem[]; readonly dropped: number } {
  const merged = mergeSplitTables(items, wordBoxes)
  const filtered = filterProseTables(merged.items, wordBoxes)
  return { items: filtered.items, dropped: merged.merged + filtered.dropped }
}
