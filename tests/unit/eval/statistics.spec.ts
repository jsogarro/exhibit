import { expect, it } from "vitest"
import { correctedRate, predictionPoweredMean, wilsonInterval } from "../../../eval/stats/estimators"

it("AC-72: Wilson, Rogan-Gladen and prediction-powered estimates agree with hand calculations", () => {
  const bounds = wilsonInterval(5, 10)
  expect(bounds.low).toBeCloseTo(0.2365930905, 9)
  expect(bounds.high).toBeCloseTo(0.7634069095, 9)
  // (0.4 + 0.9 - 1) / (0.8 + 0.9 - 1) = 3/7.
  const corrected = correctedRate(40, 100, { sensitivity: 0.8, specificity: 0.9 })
  expect(corrected.point).toBeCloseTo(3 / 7)
  expect(corrected.low).toBeCloseTo((wilsonInterval(40, 100).low - 0.1) / 0.7)
  expect(() => correctedRate(40, 100, { sensitivity: 0.4, specificity: 0.6 })).toThrow()
  // Unlabelled predictions average 1/2. Paired label-minus-prediction averages 1/4.
  const ppi = predictionPoweredMean([0, 0, 1, 1], [{ label: 1, prediction: 0 }, { label: 0, prediction: 0 },
    { label: 1, prediction: 1 }, { label: 0, prediction: 0 }])
  expect(ppi.point).toBe(0.75)
  expect(ppi.low).toBeCloseTo(0.75 - 1.95996398454 * Math.sqrt(1 / 12 + 1 / 16))
  expect(ppi.high).toBe(1)
})
