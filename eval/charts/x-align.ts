import type { GoldChart } from "./gold"
import type { ChartPredictionSeries } from "./types"
import { indexAt, isCoarser, parseXKey, type PeriodFreq, type XKey } from "./x-key"

type GoldPoint = GoldChart["series"][number]["points"][number]
type PredPoint = ChartPredictionSeries["points"][number]
type PeriodKey = XKey & { readonly kind: "period" }
type Range = ReadonlyMap<PeriodFreq, { readonly lo: number; readonly hi: number }>

export interface Alignment {
  readonly gp: GoldPoint
  readonly pp: PredPoint
  // Distance in gold periods between the gold point and the prediction scored against it.
  readonly offset: number
}

interface GoldIndex {
  readonly labels: ReadonlyMap<string, GoldPoint>
  readonly periods: readonly { readonly gp: GoldPoint; readonly key: PeriodKey }[]
  readonly range: Range
}

function indexGold(points: readonly GoldPoint[]): GoldIndex {
  const labels = new Map<string, GoldPoint>()
  const periods: { gp: GoldPoint; key: PeriodKey }[] = []
  for (const gp of points) {
    const key = parseXKey(gp.x)
    if (key.kind === "label") {
      labels.set(key.text, gp)
    } else {
      periods.push({ gp, key })
    }
  }
  periods.sort((a, b) => a.key.idx - b.key.idx)
  const range = new Map<PeriodFreq, { lo: number; hi: number }>()
  for (const { key } of periods) {
    const r = range.get(key.freq)
    range.set(key.freq, { lo: Math.min(r?.lo ?? key.idx, key.idx), hi: Math.max(r?.hi ?? key.idx, key.idx) })
  }
  return { labels, periods, range }
}

function offsetTo(pred: PeriodKey, gold: PeriodKey, range: Range): number | null {
  // A tick coarser than the gold period ("2003" against months) labels the whole period: it matches the first gold
  // point inside it, and nothing outside it.
  if (isCoarser(pred.freq, gold.freq)) {
    return indexAt(gold, pred.freq) === pred.idx ? 0 : null
  }
  const idx = indexAt(pred, gold.freq)
  const r = range.get(gold.freq)
  return idx === null || !r || idx < r.lo || idx > r.hi ? null : Math.abs(idx - gold.idx)
}

function nearestGold(pred: PeriodKey, index: GoldIndex): { readonly gp: GoldPoint; readonly offset: number } | null {
  let nearest: { readonly gp: GoldPoint; readonly offset: number } | null = null
  for (const g of index.periods) {
    const offset = offsetTo(pred, g.key, index.range)
    if (offset !== null && (!nearest || offset < nearest.offset)) {
      nearest = { gp: g.gp, offset }
    }
  }
  return nearest
}

// One prediction per gold point: the exact label or period first, else the nearest gold period inside the gold range.
// Gold values are never interpolated.
export function alignPoints(goldPoints: readonly GoldPoint[], predPoints: readonly PredPoint[]): Alignment[] {
  const index = indexGold(goldPoints)
  const best = new Map<GoldPoint, Alignment>()
  for (const pp of predPoints) {
    const key = parseXKey(pp.x)
    const hit = key.kind === "label" ? labelHit(key.text, index) : nearestGold(key, index)
    const held = hit ? best.get(hit.gp) : undefined
    if (hit && (!held || hit.offset < held.offset)) {
      best.set(hit.gp, { ...hit, pp })
    }
  }
  return [...best.values()]
}

function labelHit(text: string, index: GoldIndex): { readonly gp: GoldPoint; readonly offset: number } | null {
  const gp = index.labels.get(text)
  return gp ? { gp, offset: 0 } : null
}
