import { CHART_SHAPES, chartInputJsonSchemas } from "../../../core/domain/charts/inputs"
import { HELPER_TOOL_NAMES } from "../path-i"
import { type ChartExtractionResult, type ChartMethod, formatChartId } from "../types"
import { predictionFromPathV, readPathV, type VectorLookup } from "./m1-path-v"

// Path V supplies the values; one helper call from the model supplies only the series names.
export function createM3Method(vectorFor: VectorLookup): ChartMethod {
  const schemas = chartInputJsonSchemas()
  const tools = CHART_SHAPES.map((shape) => ({ name: HELPER_TOOL_NAMES[shape], schema: schemas[shape] }))
  return {
    id: "M3",
    async extract(input, caller): Promise<ChartExtractionResult> {
      const read = await readPathV(input, vectorFor)
      if (!read.ok) return { ok: false, reason: read.reason, costUsd: 0, latencyMs: 0 }
      const res = await caller.call({
        task: "extract.chart.series", method: "M3", chartId: formatChartId(input.ref), tools,
        prompt: `Shape: ${read.shape}. Name each of the ${String(read.series.length)} series in legend order.`,
        ...(input.imageDataUrl ? { imageDataUrl: input.imageDataUrl } : {}),
      })
      const args = res.toolCalls?.[0]?.arguments as { series?: { name?: unknown }[] } | undefined
      const names = args?.series?.map((s) => (typeof s.name === "string" ? s.name : ""))
      const named = names?.length === read.series.length && names.every(Boolean) ? names : undefined
      return { ok: true, prediction: predictionFromPathV(input, read, named), costUsd: res.costUsd, latencyMs: res.latencyMs }
    },
  }
}
