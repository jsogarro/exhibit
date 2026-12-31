import { Z_95, wilsonInterval } from "../stats"

export { wilsonInterval }

const clipped = (rate: number) => Math.max(0, Math.min(1, rate))

function probability(value: number): number {
  if (!(value >= 0 && value <= 1)) throw new RangeError("Expected a probability in [0, 1]")
  return value
}

// The interval conditions on the supplied sensitivity and specificity.
export function correctedRate(positive: number, total: number, judge: { sensitivity: number; specificity: number }) {
  const { sensitivity, specificity } = judge
  const slope = probability(sensitivity) + probability(specificity) - 1
  if (slope <= 0 || total <= 0) throw new RangeError("Correction needs observations and an informative judge")
  const raw = wilsonInterval(positive, total)
  const correct = (rate: number) => clipped((rate + specificity - 1) / slope)
  return { point: correct(raw.point), low: correct(raw.low), high: correct(raw.high), n: total }
}

function meanAndVariance(values: readonly number[]) {
  if (values.length < 2) throw new RangeError("PPI needs at least two observations per sample")
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)
  return { mean, varianceOfMean: variance / values.length }
}

export function predictionPoweredMean(unlabelled: readonly number[], labelled: readonly { label: number; prediction: number }[]) {
  const predictions = meanAndVariance(unlabelled.map(probability))
  const residuals = meanAndVariance(labelled.map(pair => probability(pair.label) - probability(pair.prediction)))
  const estimate = predictions.mean + residuals.mean
  const margin = Z_95 * Math.sqrt(predictions.varianceOfMean + residuals.varianceOfMean)
  return { point: clipped(estimate), low: clipped(estimate - margin), high: clipped(estimate + margin),
    labelled: labelled.length, unlabelled: unlabelled.length }
}
