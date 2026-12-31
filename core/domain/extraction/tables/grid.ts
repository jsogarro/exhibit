import type { CanonicalBox } from "../../canonical/page.schema"
import { parseNumber } from "../numbers"
import type { PageWordBox } from "../stage1/tables"
import { wordsInBox } from "../textlayer-check"

export interface GridCell {
  readonly text: string
  readonly box: CanonicalBox
}

// Text rows of one table item, columns aligned; the model sees this and assigns header spans only.
export interface TextGrid {
  readonly caption: readonly string[]
  readonly rows: readonly (readonly (GridCell | null)[])[]
  readonly nCols: number
}

const LINE_Y_FRAC = 0.5
const MIN_COL_GAP = 0.01
const COL_GAP_HEIGHT_MULT = 1.2
const INTERVAL_PAD = 0.002

type Segment = readonly PageWordBox[]
interface Interval { x0: number; x1: number }

function lines(words: readonly PageWordBox[]): PageWordBox[][] {
  const out: PageWordBox[][] = []
  for (const w of words.toSorted((a, b) => a.y + a.h / 2 - (b.y + b.h / 2))) {
    const prev = out.at(-1)
    const prevCy = prev ? prev.reduce((s, p) => s + p.y + p.h / 2, 0) / prev.length : Number.NaN
    if (prev && Math.abs(w.y + w.h / 2 - prevCy) <= LINE_Y_FRAC * w.h) prev.push(w)
    else out.push([w])
  }
  return out.map((l) => l.toSorted((a, b) => a.x - b.x))
}

function segments(line: readonly PageWordBox[]): Segment[] {
  const heights = line.map((w) => w.h).toSorted((a, b) => a - b)
  const gap = Math.max(MIN_COL_GAP, COL_GAP_HEIGHT_MULT * heights[Math.floor(heights.length / 2)])
  const out: PageWordBox[][] = []
  for (const w of line) {
    const last = out.at(-1)?.at(-1)
    if (last && w.x - (last.x + last.w) <= gap) out.at(-1)?.push(w)
    else out.push([w])
  }
  return out
}

const text = (s: Segment): string => s.map((w) => w.text).join(" ")
const span = (s: Segment): Interval => ({ x0: s[0].x, x1: Math.max(...s.map((w) => w.x + w.w)) })
const isNumeric = (s: Segment): boolean => parseNumber(text(s)).value !== null

function union(boxes: readonly CanonicalBox[]): CanonicalBox {
  const x0 = Math.min(...boxes.map((b) => b.x))
  const y0 = Math.min(...boxes.map((b) => b.y))
  return { x: x0, y: y0, w: Math.max(...boxes.map((b) => b.x + b.w)) - x0, h: Math.max(...boxes.map((b) => b.y + b.h)) - y0 }
}

// Column extents come from rows holding numbers, so a wide spanning header cannot merge two columns.
function columnIntervals(rows: readonly Segment[][]): Interval[] {
  const spans = rows.filter((r) => r.some(isNumeric)).flat().map(span).toSorted((a, b) => a.x0 - b.x0)
  const out: Interval[] = []
  for (const s of spans) {
    const last = out.at(-1)
    if (last && s.x0 <= last.x1 + INTERVAL_PAD) last.x1 = Math.max(last.x1, s.x1)
    else out.push({ ...s })
  }
  return out
}

function columnOf(seg: Interval, cols: readonly Interval[]): number {
  const overlap = (c: Interval): number => Math.min(seg.x1, c.x1) - Math.max(seg.x0, c.x0)
  const centre = (i: Interval): number => (i.x0 + i.x1) / 2
  let best = 0
  for (let i = 1; i < cols.length; i += 1) {
    const [a, b] = [overlap(cols[i]), overlap(cols[best])]
    if (a > b || (a <= 0 && b <= 0 && Math.abs(centre(cols[i]) - centre(seg)) < Math.abs(centre(cols[best]) - centre(seg)))) best = i
  }
  return best
}

export function buildGrid(words: readonly PageWordBox[], bbox: CanonicalBox): TextGrid | null {
  const segLines = lines(wordsInBox(words, bbox)).map(segments)
  const first = segLines.findIndex((l) => l.length >= 2)
  const last = segLines.findLastIndex((l) => l.length >= 2)
  if (first < 0) return null
  const body = segLines.slice(first, last + 1)
  const cols = columnIntervals(body)
  if (cols.length < 2) return null
  const rows = body.map((line) => {
    const cells: Segment[][] = cols.map(() => [])
    for (const seg of line) cells[columnOf(span(seg), cols)].push(seg)
    return cells.map((segs): GridCell | null =>
      segs.length === 0 ? null : { text: segs.map(text).join(" "), box: union(segs.flat()) })
  })
  return { caption: segLines.slice(0, first).map((l) => l.map(text).join(" ")), rows, nCols: cols.length }
}
