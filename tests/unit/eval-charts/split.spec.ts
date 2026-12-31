import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import type { GoldChart } from "../../../eval/charts/gold"
import {
  CS_ERROR_ABS_MIN_CHARTS,
  computeCalibErrorAbs,
  splitChartGold,
} from "../../../eval/charts/split"

function docHash(index: number): string {
  return createHash("sha256").update(`doc-${String(index)}`).digest("hex")
}

function makeChart(docIndex: number, ordinal: number, shape: GoldChart["shape"]): GoldChart {
  return {
    ref: {
      docSha256: docHash(docIndex),
      page: 1 + ordinal,
      regionOrdinal: ordinal,
      titleFingerprint: `${shape}-${String(docIndex)}-${String(ordinal)}`,
    },
    shape,
    origin: "vector",
    hasPrintedLabels: false,
    axes: {
      x: { label: "X" },
      yLeft: { label: "Y", span: 100 },
    },
    series: [{ name: "S", axis: "left", points: [{ x: "1", y: 10, labelled: false }] }],
  }
}

describe("eval/charts split builder", () => {
  it("AC-97@M1: the split is by document and sizes calib per shape", () => {
    const charts: GoldChart[] = []
    for (let doc = 0; doc < 120; doc += 1) {
      charts.push(makeChart(doc, 0, "line"))
      charts.push(makeChart(doc, 1, "line"))
    }
    for (let doc = 120; doc < 130; doc += 1) {
      charts.push(makeChart(doc, 0, "pie"))
    }

    const split = splitChartGold(charts)
    const devDocs = new Set(split.dev.map((c) => c.ref.docSha256))
    const calibDocs = new Set(split.calib.map((c) => c.ref.docSha256))
    const testDocs = new Set(split.test.map((c) => c.ref.docSha256))

    for (const d of devDocs) {
      expect(calibDocs.has(d)).toBe(false)
      expect(testDocs.has(d)).toBe(false)
    }
    for (const d of calibDocs) {
      expect(testDocs.has(d)).toBe(false)
    }
    expect(split.dev.length + split.calib.length + split.test.length).toBe(charts.length)

    expect(split.calibCountByShape.line).toBeGreaterThanOrEqual(CS_ERROR_ABS_MIN_CHARTS)
    expect(split.calibCountByShape.pie).toBeLessThan(CS_ERROR_ABS_MIN_CHARTS)
    expect(split.shapesWithoutErrorAbs).toContain("pie")
    expect(split.shapesWithoutErrorAbs).not.toContain("line")

    const errorAbs = computeCalibErrorAbs(split, {
      line: [1, 2, 3, 4],
      pie: [1, 2],
    })
    expect(errorAbs.line.eligible).toBe(true)
    expect(errorAbs.line.errorAbsPct).not.toBeNull()
    expect(errorAbs.pie.eligible).toBe(false)
    expect(errorAbs.pie.errorAbsPct).toBeNull()
  })
})
