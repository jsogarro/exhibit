import { readFileSync } from "node:fs"
import * as path from "node:path"

import { z } from "zod"

import { CHART_SHAPES } from "../../core/domain/charts/inputs"
import { createPathIMethod } from "./path-i"
import {
  type ChartExtractionInput,
  type ChartExtractionResult,
  type ChartMethod,
  type ChartModelCaller,
  type ChartPrediction,
  describeIssues,
  formatChartId,
  responseSchemaFor,
} from "./types"

export { createPathIMethod }

const AxisNameSchema = z.enum(["left", "right", "none"])
const XValSchema = z.union([z.string(), z.number()])
const TickSchema = z.object({ value: z.number(), px: z.number() }).strict()

const M2PointSchema = z
  .object({ x: XValSchema, y: z.number().nullable(), labelled: z.boolean().default(false) })
  .strict()

const M2ResponseSchema = z
  .object({
    shape: z.enum(CHART_SHAPES),
    series: z
      .array(z.object({ name: z.string().min(1), axis: AxisNameSchema, points: z.array(M2PointSchema).min(1) }).strict())
      .min(1),
  })
  .strict()

const M4PointSchema = z
  .object({ x: XValSchema, yPx: z.number().nullable(), printedLabel: z.number().nullable().optional() })
  .strict()

const M4ResponseSchema = z
  .object({
    shape: z.enum(CHART_SHAPES),
    axes: z.object({ left: z.array(TickSchema).min(2).optional(), right: z.array(TickSchema).min(2).optional() }).strict(),
    series: z
      .array(z.object({ name: z.string().min(1), axis: AxisNameSchema, points: z.array(M4PointSchema).min(1) }).strict())
      .min(1),
  })
  .strict()

const SecondReadSchema = z
  .object({ shape: z.enum(CHART_SHAPES), seriesCount: z.number().int().min(1), yMin: z.number(), yMax: z.number() })
  .strict()

interface LinearFit {
  readonly slope: number
  readonly intercept: number
}

function loadPrompt(fileName: string): string {
  return readFileSync(path.resolve(import.meta.dirname, "prompts", fileName), "utf8")
}

function fitLinearCalibration(
  ticks: readonly { readonly value: number; readonly px: number }[],
): LinearFit | null {
  if (ticks.length < 2) {
    return null
  }
  const meanPx = ticks.reduce((s, t) => s + t.px, 0) / ticks.length
  const meanVal = ticks.reduce((s, t) => s + t.value, 0) / ticks.length
  let num = 0
  let den = 0
  for (const t of ticks) {
    const dx = t.px - meanPx
    num += dx * (t.value - meanVal)
    den += dx * dx
  }
  if (den === 0) {
    return null
  }
  const slope = num / den
  return { slope, intercept: meanVal - slope * meanPx }
}

function calibrateM4Series(
  parsed: z.infer<typeof M4ResponseSchema>,
): ChartPrediction["series"] | null {
  const leftFit = parsed.axes.left ? fitLinearCalibration(parsed.axes.left) : null
  const rightFit = parsed.axes.right ? fitLinearCalibration(parsed.axes.right) : null
  const series: ChartPrediction["series"][number][] = []

  for (const s of parsed.series) {
    const fit = s.axis === "right" ? rightFit : leftFit
    if (s.axis !== "none" && !fit) {
      return null
    }
    series.push({
      name: s.name,
      axis: s.axis,
      points: s.points.map((pt) => {
        if (typeof pt.printedLabel === "number") {
          return { x: pt.x, y: pt.printedLabel, labelled: true }
        }
        if (pt.yPx === null || !fit) {
          return { x: pt.x, y: null, labelled: false }
        }
        return { x: pt.x, y: fit.slope * pt.yPx + fit.intercept, labelled: false }
      }),
    })
  }
  return series
}

function formatPrompt(template: string, input: ChartExtractionInput): string {
  return `${template}\n\nCrop: ${input.cropDescription}\nText layer:\n${input.textLayer}`
}

export function createM2Method(): ChartMethod {
  const promptTemplate = loadPrompt("m2-vlm-only.md")
  return {
    id: "M2",
    async extract(input: ChartExtractionInput, caller: ChartModelCaller): Promise<ChartExtractionResult> {
      const response = await caller.call({
        task: "extract.chart.series",
        method: "M2",
        chartId: formatChartId(input.ref),
        prompt: formatPrompt(promptTemplate, input),
        imageDataUrl: input.imageDataUrl,
        responseSchema: responseSchemaFor("m2_response", M2ResponseSchema),
      })
      const parsed = M2ResponseSchema.safeParse(response.content)
      if (!parsed.success) {
        return { ok: false, reason: "invalid_schema", detail: describeIssues(parsed.error), costUsd: response.costUsd, latencyMs: response.latencyMs }
      }
      return {
        ok: true,
        prediction: { ref: input.ref, shape: parsed.data.shape, confidence: "medium", series: parsed.data.series },
        costUsd: response.costUsd,
        latencyMs: response.latencyMs,
      }
    },
  }
}

export function createM4Method(): ChartMethod {
  const promptTemplate = loadPrompt("m4-calibrated.md")
  return {
    id: "M4",
    async extract(input: ChartExtractionInput, caller: ChartModelCaller): Promise<ChartExtractionResult> {
      const response = await caller.call({
        task: "extract.chart.series",
        method: "M4",
        chartId: formatChartId(input.ref),
        prompt: formatPrompt(promptTemplate, input),
        imageDataUrl: input.imageDataUrl,
        responseSchema: responseSchemaFor("m4_response", M4ResponseSchema),
      })
      const parsed = M4ResponseSchema.safeParse(response.content)
      if (!parsed.success) {
        return { ok: false, reason: "invalid_schema", detail: describeIssues(parsed.error), costUsd: response.costUsd, latencyMs: response.latencyMs }
      }
      const calibrated = calibrateM4Series(parsed.data)
      if (!calibrated) {
        return { ok: false, reason: "calibration_failed", costUsd: response.costUsd, latencyMs: response.latencyMs }
      }
      return {
        ok: true,
        prediction: { ref: input.ref, shape: parsed.data.shape, confidence: "medium", series: calibrated },
        costUsd: response.costUsd,
        latencyMs: response.latencyMs,
      }
    },
  }
}

function secondReadAgrees(pred: ChartPrediction, check: z.infer<typeof SecondReadSchema>): boolean {
  if (pred.shape !== check.shape || pred.series.length !== check.seriesCount) {
    return false
  }
  const ys = pred.series.flatMap((s) => s.points).map((p) => p.y).filter((y): y is number => y !== null)
  if (ys.length === 0) {
    return false
  }
  const span = Math.max(Math.abs(check.yMax - check.yMin), 1)
  const tol = span * 0.2
  return Math.abs(Math.min(...ys) - check.yMin) <= tol && Math.abs(Math.max(...ys) - check.yMax) <= tol
}

export function createM5Method(baseMethod: ChartMethod): ChartMethod {
  const promptTemplate = loadPrompt("m5-second-read.md")
  return {
    id: "M5",
    async extract(input: ChartExtractionInput, caller: ChartModelCaller): Promise<ChartExtractionResult> {
      const base = await baseMethod.extract(input, caller)
      if (!base.ok) {
        return base
      }
      const second = await caller.call({
        task: "extract.check.second",
        method: "M5",
        chartId: formatChartId(input.ref),
        prompt: formatPrompt(promptTemplate, input),
        imageDataUrl: input.imageDataUrl,
        responseSchema: responseSchemaFor("m5_second_read", SecondReadSchema),
      })
      const costUsd = base.costUsd + second.costUsd
      const latencyMs = base.latencyMs + second.latencyMs
      const parsed = SecondReadSchema.safeParse(second.content)
      if (!parsed.success) {
        return { ok: false, reason: "invalid_second_read_schema", detail: describeIssues(parsed.error), costUsd, latencyMs }
      }
      const confidence = secondReadAgrees(base.prediction, parsed.data) ? "high" : "low"
      return { ok: true, prediction: { ...base.prediction, confidence }, costUsd, latencyMs }
    },
  }
}
