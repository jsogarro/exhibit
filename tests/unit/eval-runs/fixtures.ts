import { createHash } from "node:crypto"

import { GoldChartSchema, type GoldChart } from "../../../eval/charts/gold"
import { assignDocumentSplit } from "../../../eval/charts/split"
import type { ChartModelCaller, ChartModelCallRequest } from "../../../eval/charts/types"
import type { RouteEstimate } from "../../../eval/run-support"

export const noop = (): void => undefined
export const SECRET_TITLE = "zz-secret-title-fingerprint"
export const SECRET_SERIES = "ZZ Secret Series Name"

export const ROUTE: RouteEstimate = {
  model: "fake/vlm",
  provider: "FakeProvider",
  tableVersion: "a".repeat(64),
  costCeilingUsd: 0.05,
  proxy: false,
}

export function docInSplit(split: "dev" | "calib" | "test", n = 0): string {
  let seen = 0
  for (let i = 0; i < 10_000; i += 1) {
    const sha = createHash("sha256").update(`fixture-doc-${String(i)}`).digest("hex")
    if (assignDocumentSplit(sha) === split) {
      if (seen === n) return sha
      seen += 1
    }
  }
  throw new Error("no doc found")
}

export function makeGold(docSha256: string, shape: GoldChart["shape"] = "line", ordinal = 0): GoldChart {
  return GoldChartSchema.parse({
    ref: { docSha256, page: 3, regionOrdinal: ordinal, titleFingerprint: SECRET_TITLE },
    shape,
    origin: "vector",
    hasPrintedLabels: false,
    axes: { x: { label: "Year" }, yLeft: { label: "Percent", span: 10 } },
    series: [{ name: SECRET_SERIES, axis: "left", points: [{ x: "a", y: 1, labelled: false }, { x: "b", y: 2, labelled: false }, { x: "c", y: 3, labelled: false }] }],
  })
}

export interface FakeChartCaller extends ChartModelCaller {
  readonly requests: ChartModelCallRequest[]
}

// Answers every arm with the gold series shifted by `offset` y-units (span is 10, so 1 unit = 10 % of span).
export function fakeChartCaller(offset: number, costUsd = 0.01): FakeChartCaller {
  const requests: ChartModelCallRequest[] = []
  const ys = [1, 2, 3].map((y) => y + offset)
  const xs = ["a", "b", "c"]
  return {
    requests,
    call(req) {
      requests.push(req)
      const meta = { costUsd, latencyMs: 5 }
      if (req.task === "extract.check.second") {
        return Promise.resolve({ ...meta, content: { shape: "line", seriesCount: 1, yMin: 1, yMax: 3 } })
      }
      if (req.method === "path-i") {
        return Promise.resolve({
          ...meta,
          toolCalls: [{ name: "plot_line", arguments: { title: "t", xAxis: { label: "Year" }, yAxis: { label: "Percent" }, series: [{ name: SECRET_SERIES, x: xs, y: ys }] } }],
        })
      }
      if (req.method === "M4") {
        return Promise.resolve({
          ...meta,
          content: {
            shape: "line",
            axes: { left: [{ value: 0, px: 0 }, { value: 10, px: 100 }] },
            series: [{ name: SECRET_SERIES, axis: "left", points: xs.map((x, i) => ({ x, yPx: ys[i] * 10 })) }],
          },
        })
      }
      return Promise.resolve({
        ...meta,
        content: { shape: "line", series: [{ name: SECRET_SERIES, axis: "left", points: xs.map((x, i) => ({ x, y: ys[i], labelled: false })) }] },
      })
    },
  }
}
