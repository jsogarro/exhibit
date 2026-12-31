import { z } from "zod"

import type { ValidatedRuleTable } from "../ai/rule-table"

const SHA256_RE = /^[0-9a-f]{64}$/

export type HitStrength = "strong" | "weak"

export interface StrengthFeatures {
  readonly bm25Rank: number | null
  readonly bm25NormScore: number
  readonly vectorCosine: number | null
  readonly armsAgreeing: boolean
  readonly rerankScore: number | null
  readonly matchedTitleOrCells: boolean
  readonly orFallbackOnly: boolean
}

export const StrengthCalibrationSchema = z
  .object({
    schemaVersion: z.literal("cs.calibration.strength/1"),
    placeholder: z.boolean(),
    measuredRows: z.record(z.string().min(1), z.string().regex(SHA256_RE)),
    intercept: z.number(),
    weights: z
      .object({
        bm25InvRank: z.number(),
        bm25NormScore: z.number(),
        vectorCosine: z.number(),
        armsAgreeing: z.number(),
        rerankScore: z.number(),
        matchedTitleOrCells: z.number(),
      })
      .strict(),
    strongThreshold: z.number().min(0).max(1),
  })
  .strict()

export type StrengthCalibration = z.infer<typeof StrengthCalibrationSchema>

export interface CalibrationValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

export function parseStrengthCalibration(raw: unknown): StrengthCalibration {
  return StrengthCalibrationSchema.parse(raw)
}

export function scoreStrength(features: StrengthFeatures, cal: StrengthCalibration): number {
  const bm25InvRank = features.bm25Rank !== null && features.bm25Rank > 0 ? 1 / features.bm25Rank : 0
  const vectorCosine = features.vectorCosine ?? 0
  const rerankScore = features.rerankScore ?? 0
  const zVal =
    cal.intercept +
    cal.weights.bm25InvRank * bm25InvRank +
    cal.weights.bm25NormScore * features.bm25NormScore +
    cal.weights.vectorCosine * vectorCosine +
    cal.weights.armsAgreeing * (features.armsAgreeing ? 1 : 0) +
    cal.weights.rerankScore * rerankScore +
    cal.weights.matchedTitleOrCells * (features.matchedTitleOrCells ? 1 : 0)
  return 1 / (1 + Math.exp(-zVal))
}

export function classifyStrength(features: StrengthFeatures, cal: StrengthCalibration): HitStrength {
  // AC-45: OR-fallback hits are always flagged weak
  if (features.orFallbackOnly) {
    return "weak"
  }
  return scoreStrength(features, cal) >= cal.strongThreshold ? "strong" : "weak"
}

export function shouldAbstain(
  hits: readonly { readonly strength: HitStrength }[],
  isBrowse: boolean,
): boolean {
  if (isBrowse) {
    return false
  }
  return !hits.some((h) => h.strength === "strong")
}

export function validateStrengthCalibration(
  cal: StrengthCalibration,
  table: ValidatedRuleTable,
): CalibrationValidationResult {
  const errors: string[] = []
  const byId = new Map(table.rules.map((r) => [r.id, r]))

  for (const [rowId, expectedVersion] of Object.entries(cal.measuredRows)) {
    const current = byId.get(rowId)
    if (!current) {
      errors.push(`Calibration references missing rule row "${rowId}"`)
      continue
    }
    if (current.rowVersion !== expectedVersion) {
      errors.push(
        `Calibration rowVersion mismatch for "${rowId}": expected ${expectedVersion}, got ${current.rowVersion}`,
      )
    }
  }

  for (const row of table.rules) {
    const isMeasuredTask = row.task.startsWith("embed.") || row.task === "rerank"
    if (isMeasuredTask && !(row.id in cal.measuredRows)) {
      errors.push(`Calibration missing measured rowVersion for "${row.id}" (${row.task})`)
    }
  }

  return { ok: errors.length === 0, errors }
}
