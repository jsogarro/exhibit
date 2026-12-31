import { expect, it } from "vitest"
import { measureDensities } from "../../../scripts/eval/densities"

it("AC-141: M7 public page counts produce per-class p95 densities including empty pages", () => {
  const docs = [{ docSha256: "a".repeat(64), documentClass: "report", pageItemCounts: [0, 0, 2] },
    { docSha256: "b".repeat(64), documentClass: "report", pageItemCounts: [6] },
    { docSha256: "c".repeat(64), documentClass: "slides", pageItemCounts: [12] }]
  const result = measureDensities({ source: "m7-public", documents: docs }, "d".repeat(64))
  expect(result).not.toHaveProperty("placeholder")
  expect(result.byClass.report.medianItemsPerPage).toBe(1)
  expect(result.byClass.report.p95ItemsPerPage).toBeCloseTo(5.4)
  expect(result.byClass.slides.p95ItemsPerPage).toBe(12)
  expect(result.sampleCount).toBe(5)
  expect(result.tableVersion).toBe("d".repeat(64))
  expect(() => measureDensities({ source: "private", documents: docs }, "d".repeat(64))).toThrow()
})
