import { expect, it } from "vitest"
import { clusterBootstrap, wilsonInterval } from "../../../eval/stats"
import { runStats } from "../../../eval/report/write"

it("AC-72: the CLI reproduces Wilson bounds and the document bootstrap at a fixed seed", () => {
  const args = ["wilson", "5", "10"]
  expect(JSON.parse(runStats(args).stdout)).toEqual(wilsonInterval(5, 10))
  const clusters = [[0, 0, 0], [1]]
  const interval = clusterBootstrap(clusters)
  // Two draws with replacement give 0, 1/4 or 1 with probabilities 1/4, 1/2, 1/4.
  expect(interval).toEqual({ point: 0.25, low: 0, high: 1, n: 2 })
  expect(JSON.parse(runStats(["cluster-bootstrap", JSON.stringify(clusters)]).stdout)).toEqual(interval)
})
