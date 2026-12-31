import { z } from "zod"
import type { ValidatedRuleTable } from "../../core/domain/ai/rule-table"
import { StrengthCalibrationSchema, validateStrengthCalibration } from "../../core/domain/search/strength"
import { assignDocumentSplit } from "../../eval/charts/split"
import { runProducer } from "../../eval/report/producer"

const features = StrengthCalibrationSchema.shape.weights
const measurements = z.object({
  measuredRows: StrengthCalibrationSchema.shape.measuredRows,
  rows: z.array(z.object({
    docSha256: z.string().regex(/^[0-9a-f]{64}$/), features, relevant: z.boolean(),
  })).min(1),
})

function fitCoefficients(rows: z.infer<typeof measurements>["rows"]) {
  const keys = features.keyof().options
  const zero = features.parse(Object.fromEntries(keys.map(key => [key, 0])))
  const weights = { ...zero }
  let intercept = 0
  // Batch logistic regression with a small ridge penalty for separable calibration sets.
  for (let step = 0; step < 500; step++) {
    const gradient = { ...zero }
    let biasGradient = 0
    for (const row of rows) {
      const logit = keys.reduce((sum, key) => sum + weights[key] * row.features[key], intercept)
      const error = Number(row.relevant) - 1 / (1 + Math.exp(-logit))
      biasGradient += error
      for (const key of keys) gradient[key] += error * row.features[key]
    }
    intercept += 0.25 * biasGradient / rows.length
    for (const key of keys) weights[key] += 0.25 * (gradient[key] / rows.length - 0.01 * weights[key])
  }
  return { intercept, weights }
}

export function fitStrength(input: unknown, table: ValidatedRuleTable) {
  const { rows, measuredRows } = measurements.parse(input)
  if (rows.some(row => assignDocumentSplit(row.docSha256) !== "calib")) throw new Error("Expected only calib documents")
  if (new Set(rows.map(row => row.relevant)).size < 2) throw new Error("Strength fitting needs both relevance labels")

  const calibration = StrengthCalibrationSchema.parse({
    schemaVersion: "cs.calibration.strength/1", placeholder: false, measuredRows, ...fitCoefficients(rows), strongThreshold: 0.5,
  })
  const validation = validateStrengthCalibration(calibration, table)
  if (!validation.ok) throw new Error(validation.errors.join("\n"))
  return calibration
}

if (import.meta.main) runProducer(fitStrength)
