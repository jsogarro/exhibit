import { readFileSync } from "node:fs"
import * as path from "node:path"

import {
  CHART_INPUT_SCHEMAS,
  CHART_SHAPES,
  chartInputJsonSchemas,
  type ChartInputMap,
  type ChartShape,
} from "../../core/domain/charts/inputs"
import {
  type ChartExtractionInput,
  type ChartExtractionResult,
  type ChartMethod,
  type ChartMethodId,
  type ChartModelCaller,
  type ChartModelCallRequest,
  type ChartModelCallResponse,
  type ChartModelTool,
  type ChartPredictionSeries,
  describeIssues,
  formatChartId,
} from "./types"

export interface RecordedChartEntry {
  readonly method: ChartMethodId
  readonly task: ChartModelCallRequest["task"]
  readonly chartId: string
  readonly response: ChartModelCallResponse
}

export const HELPER_TOOL_NAMES: Readonly<Record<ChartShape, string>> = {
  line: "plot_line",
  bar: "plot_bar",
  stacked_bar: "plot_stacked_bar",
  area: "plot_area",
  scatter: "plot_scatter",
  pie: "plot_pie",
  dual_axis: "plot_dual_axis",
  combo: "plot_combo",
}

const TOOL_TO_SHAPE = new Map<string, ChartShape>(
  CHART_SHAPES.map((shape) => [HELPER_TOOL_NAMES[shape], shape]),
)

export function createRecordedChartCaller(
  entries: readonly RecordedChartEntry[],
): ChartModelCaller {
  const byKey = new Map<string, ChartModelCallResponse>()
  for (const entry of entries) {
    byKey.set(`${entry.method}::${entry.task}::${entry.chartId}`, entry.response)
  }
  return {
    call(req: ChartModelCallRequest): Promise<ChartModelCallResponse> {
      const key = `${req.method}::${req.task}::${req.chartId}`
      const hit = byKey.get(key)
      if (!hit) {
        return Promise.reject(new Error(`Missing recorded chart response for ${key}`))
      }
      return Promise.resolve(hit)
    },
  }
}

function buildHelperTools(): readonly ChartModelTool[] {
  const schemas = chartInputJsonSchemas()
  return CHART_SHAPES.map((shape) => ({
    name: HELPER_TOOL_NAMES[shape],
    schema: schemas[shape],
  }))
}

function loadPathIPrompt(): string {
  return readFileSync(path.resolve(import.meta.dirname, "prompts", "path-i.md"), "utf8")
}

function toPredictionSeries(shape: ChartShape, parsed: ChartInputMap[ChartShape]): ChartPredictionSeries[] {
  if (shape === "pie") {
    const pie = parsed as ChartInputMap["pie"]
    return [
      {
        name: pie.title,
        axis: "none",
        points: pie.slices.map((slice) => ({
          x: slice.label,
          y: slice.value,
          labelled: slice.labelled === true,
        })),
      },
    ]
  }
  const withSeries = parsed as Exclude<ChartInputMap[ChartShape], ChartInputMap["pie"]>
  return withSeries.series.map((s) => {
    const labelled = new Set(s.labelledIndices ?? [])
    const axis: "left" | "right" | "none" = "axis" in s && s.axis === "right" ? "right" : "left"
    return {
      name: s.name,
      axis,
      points: s.x.map((xVal, idx) => ({
        x: xVal ?? idx,
        y: s.y[idx],
        labelled: labelled.has(idx),
      })),
    }
  })
}

function resolvePathIResponse(
  input: ChartExtractionInput,
  response: ChartModelCallResponse,
): ChartExtractionResult {
  const calls = response.toolCalls ?? []
  const meta = { costUsd: response.costUsd, latencyMs: response.latencyMs }
  if (calls.length === 0) {
    return { ok: false, reason: "no_tool_call", ...meta }
  }
  if (calls.length > 1) {
    return { ok: false, reason: "multiple_tool_calls", ...meta }
  }
  const shape = TOOL_TO_SHAPE.get(calls[0].name)
  if (!shape) {
    return { ok: false, reason: "unknown_helper", ...meta }
  }
  const parsed = CHART_INPUT_SCHEMAS[shape].safeParse(calls[0].arguments)
  if (!parsed.success) {
    return { ok: false, reason: "invalid_tool_input", detail: describeIssues(parsed.error), ...meta }
  }
  return {
    ok: true,
    prediction: {
      ref: input.ref,
      shape,
      confidence: "medium",
      series: toPredictionSeries(shape, parsed.data),
    },
    ...meta,
  }
}

export function createPathIMethod(): ChartMethod {
  const promptTemplate = loadPathIPrompt()
  const tools = buildHelperTools()

  return {
    id: "path-i",
    async extract(input: ChartExtractionInput, caller: ChartModelCaller): Promise<ChartExtractionResult> {
      const response = await caller.call({
        task: "extract.chart.series",
        method: "path-i",
        chartId: formatChartId(input.ref),
        prompt: `${promptTemplate}\n\nCrop: ${input.cropDescription}\nText layer:\n${input.textLayer}`,
        imageDataUrl: input.imageDataUrl,
        tools,
      })
      return resolvePathIResponse(input, response)
    },
  }
}
