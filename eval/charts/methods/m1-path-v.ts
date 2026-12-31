import type { CanonicalBox } from "../../../core/domain/canonical/page.schema"
import { type PathVRead, readVectorChart, type VectorPage } from "../../../core/domain/extraction/charts/path-v"
import type { PageWordBox } from "../../../core/domain/extraction/stage1/table-words"
import type { ChartExtractionInput, ChartExtractionResult, ChartMethod, ChartPrediction } from "../types"

export interface VectorSource {
  readonly page: VectorPage
  readonly words: readonly PageWordBox[]
  readonly bbox: CanonicalBox
}

// The chart's vector paths and words, or null for a raster chart.
export type VectorLookup = (input: ChartExtractionInput) => Promise<VectorSource | null>

export type PathVOk = Extract<PathVRead, { ok: true }>

export async function readPathV(input: ChartExtractionInput, vectorFor: VectorLookup): Promise<PathVRead> {
  const src = await vectorFor(input)
  return src ? readVectorChart(src.page, src.words, src.bbox) : { ok: false, reason: "no_vector_data" }
}

export function predictionFromPathV(input: ChartExtractionInput, read: PathVOk, names?: readonly string[]): ChartPrediction {
  return {
    ref: input.ref,
    shape: read.shape,
    confidence: read.yAxis ? "medium" : "low",
    series: read.series.map((s, i) => ({
      name: names?.[i] ?? s.name,
      axis: "left",
      points: s.y.map((y, j) => ({ x: read.xLabels?.[j] ?? j, y, labelled: false })),
    })),
  }
}

export function createM1Method(vectorFor: VectorLookup): ChartMethod {
  return {
    id: "M1",
    async extract(input): Promise<ChartExtractionResult> {
      const read = await readPathV(input, vectorFor)
      if (!read.ok) return { ok: false, reason: read.reason, costUsd: 0, latencyMs: 0 }
      return { ok: true, prediction: predictionFromPathV(input, read), costUsd: 0, latencyMs: 0 }
    },
  }
}
