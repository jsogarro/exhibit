import { z } from "zod"

export type ExtractionConfidence = "high" | "medium" | "low"

export interface ChartReadSummary {
  readonly shape: string
  readonly seriesCount: number
  readonly yMin: number
  readonly yMax: number
}

export interface CodeChecks {
  readonly calibrationOk: boolean
  readonly monotoneX: boolean
}

// Only these fields of the second read are read; anything else the model says (a "confidence") is dropped.
const SecondReadSchema = z.object({
  shape: z.string().min(1),
  seriesCount: z.number().int().nonnegative(),
  yMin: z.number(),
  yMax: z.number(),
})

const RANGE_TOLERANCE = 0.1

function rangesAgree(a: ChartReadSummary, b: ChartReadSummary): boolean {
  const span = Math.max(Math.abs(a.yMax - a.yMin), Number.EPSILON)
  return Math.abs(a.yMin - b.yMin) / span <= RANGE_TOLERANCE && Math.abs(a.yMax - b.yMax) / span <= RANGE_TOLERANCE
}

// Confidence is computed by code from the checks (B§2.4), never taken from a model.
export function confidenceFromChecks(primary: ChartReadSummary, rawSecondRead: unknown, checks: CodeChecks): ExtractionConfidence {
  const second = SecondReadSchema.safeParse(rawSecondRead)
  if (!second.success) return "medium"
  const agreed = second.data.shape === primary.shape && second.data.seriesCount === primary.seriesCount && rangesAgree(primary, second.data)
  if (!agreed) return "low"
  return checks.calibrationOk && checks.monotoneX ? "high" : "medium"
}
