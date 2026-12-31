import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { retrieve } from "../../../core/application/ask/evidence"
import { CanonicalPageSchema, type CanonicalUnit } from "../../../core/domain/canonical/page.schema"
import { requirePoppler } from "../../helpers/require-poppler"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { createStage2Transport } from "../stage2/helpers"
import { askHarness } from "./helpers"

it("binds chart observations to series or axis units, x labels and the available error bounds", async ctx => {
  if (!requirePoppler(ctx)) return
  const { transport } = createStage2Transport({ stage1: () => [{
    kind: "chart", title: "Policy Rate", title_printed: true, summary: "Annual rates", key_figures: [], box_2d: [100, 100, 800, 800],
  }] })
  const h = await askHarness(ctx, { overrides: { gatewayTransport: transport } })
  await uploadPdfViaHttp({ container: h.container, filename: "rates.pdf", bytes: readFileSync("tests/fixtures/chart.pdf"),
    idempotencyKey: "chart-evidence-upload-01" })
  await drainWorkerJobs(h.container)
  const { search, itemData } = h.container.services
  const chart = CanonicalPageSchema.parse(JSON.parse(readFileSync("tests/fixtures/canonical/chart-page.json", "utf8"))).items[0].chart
  if (!search || !itemData || !chart) throw new Error("Missing chart fixture or service")
  const series = chart.series[0]
  const axis = chart.axes.find(a => a.id === series.axisId)
  if (!axis) throw new Error("Missing rate axis")
  const cases = [
    [null, "percent", null], [{ symbol: "$", kind: "currency", scale: 1 }, "currency", "USD"],
    [{ symbol: "CAD", kind: "other", scale: 1 }, "currency", "CAD"], [{ symbol: "bp", kind: "other", scale: 1 }, "bp", null],
    [{ symbol: "points", kind: "bp", scale: 1 }, "bp", null], [{ symbol: "people", kind: "count", scale: 1 }, "number", null],
  ] as const satisfies readonly (readonly [CanonicalUnit | null, string, string | null])[]
  for (const [unit, unitKind, currency] of cases) {
    const observation = series.observations[0]
    const adaptedChart = { ...chart, axes: [{ ...axis, min: unit ? null : axis.min }], series: [{ ...series, unit, observations: [
      observation, { ...series.observations[1], x: { kind: "category" as const, value: "Q4", label: "Fourth quarter" } },
      { ...series.observations[2], x: { kind: "number" as const, value: 2025 } },
    ] }] }
    const deps = { search, writer: h.writer, itemData: { ...itemData, getItemData: async (...args: Parameters<typeof itemData.getItemData>) => {
      const data = await itemData.getItemData(...args)
      return data && { ...data, table: null, chart: adaptedChart }
    } } }
    const [hit] = await retrieve(deps, h.principal, { query: "Policy Rate", requestId: "chart-evidence" })
    expect(hit.values.map(v => v.period)).toEqual(["2023", "Fourth quarter", "2025"])
    expect(hit.values[0]).toMatchObject({ unitKind, currency, scale: 1, value: 2.5, axisSpan: unit ? null : 6, errorAbs: null,
      headers: [series.name, axis.label], status: "labelled" })
    expect(hit.values[1]).toMatchObject({ value: 4.25, errorAbs: 0.15, status: "interpolated" })
  }
})
