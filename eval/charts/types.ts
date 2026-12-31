import { z } from "zod"

import type { ChartShape } from "../../core/domain/charts/inputs"
import type { GoldRef } from "./gold"

export type ChartMethodId = "M1" | "M2" | "M3" | "M4" | "M5" | "path-i"

export type ChartConfidence = "high" | "medium" | "low"

export interface ChartModelTool {
  readonly name: string
  readonly schema: Record<string, unknown>
}

export interface ChartResponseSchema {
  readonly name: string
  readonly schema: Record<string, unknown>
}

export interface ChartModelCallRequest {
  readonly task: "extract.chart.series" | "extract.check.second"
  readonly method: ChartMethodId
  readonly chartId: string
  readonly prompt: string
  readonly imageDataUrl?: string
  readonly tools?: readonly ChartModelTool[]
  readonly responseSchema?: ChartResponseSchema
}

export interface ChartModelToolCall {
  readonly name: string
  readonly arguments: unknown
}

export interface ChartModelCallResponse {
  readonly toolCalls?: readonly ChartModelToolCall[]
  readonly content?: unknown
  readonly costUsd: number
  readonly latencyMs: number
}

export interface ChartModelCaller {
  call(req: ChartModelCallRequest): Promise<ChartModelCallResponse>
}

export interface ChartExtractionInput {
  readonly ref: GoldRef
  readonly expectedShape?: ChartShape
  readonly cropDescription: string
  readonly textLayer: string
  readonly imageDataUrl?: string
}

export interface ChartPredictionPoint {
  readonly x: string | number
  readonly y: number | null
  readonly labelled: boolean
}

export interface ChartPredictionSeries {
  readonly name: string
  readonly axis: "left" | "right" | "none"
  readonly points: readonly ChartPredictionPoint[]
}

export interface ChartPrediction {
  readonly ref: GoldRef
  readonly shape: ChartShape
  readonly confidence: ChartConfidence
  readonly series: readonly ChartPredictionSeries[]
}

export type ChartExtractionResult =
  | {
      readonly ok: true
      readonly prediction: ChartPrediction
      readonly costUsd: number
      readonly latencyMs: number
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly detail?: string
      readonly costUsd: number
      readonly latencyMs: number
    }

export interface ChartMethod {
  readonly id: ChartMethodId
  extract(input: ChartExtractionInput, caller: ChartModelCaller): Promise<ChartExtractionResult>
}

export function formatChartId(ref: GoldRef): string {
  return `${ref.docSha256}:${String(ref.page)}:${String(ref.regionOrdinal)}`
}

// The same zod schema the arm parses with, so the request and the check cannot drift apart.
export function responseSchemaFor(name: string, schema: z.ZodType): ChartResponseSchema {
  return { name, schema: z.toJSONSchema(schema) }
}

// Issue paths and codes only: zod's messages for unrecognized keys name the model's invented keys, never values.
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"}: ${i.code}${i.code === "unrecognized_keys" ? ` ${i.keys.join(",")}` : ""}`)
    .join("; ")
}
