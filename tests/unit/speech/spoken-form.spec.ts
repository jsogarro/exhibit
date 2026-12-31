import { expect, it } from "vitest"
import { spokenSentence } from "../../../core/domain/speech/spoken-form"
import { itemSummary } from "../../../core/application/speech/summary"
import { CanonicalPageSchema } from "../../../core/domain/canonical/page.schema"
import chartPage from "../../fixtures/canonical/chart-page.json"

it('AC-88: interpolated values are spoken as "about … estimated"; units are expanded; the source is read aloud', () => {
  expect(
    spokenSentence({ id: "s", text: "Yield, Q3 2025: about 50 bp.", refs: [], estimated: true }, [
      "Ledger, page 4",
    ]),
  ).toBe("Yield, third quarter 2025: about 50 basis points, estimated from the chart. Source: Ledger, page 4.")
})

it("reads a chart's labelled endpoints, extreme values and change with the applicable units and hedges", () => {
  const item = CanonicalPageSchema.parse(chartPage).items[0]
  const text = itemSummary(item, {pageNo:3, publisher:"Gazette", documentTitle:"Rates"})
  expect(text).toContain("Policy Rate, 2023: 2.5 percent")
  expect(text).toContain("Policy Rate, 2025: 3.75 percent")
  expect(text).toContain("Maximum: about 4.25 percent, estimated from the chart")
  expect(text).toContain("Minimum: 2.5 percent")
  expect(text).toContain("Change: 1.25 percentage points")
})

it('AC-66@M10: speech reads "You asked" and then the phrase verbatim with no number or unit expansion', () => {
  expect(
    spokenSentence({ id: "s", text: 'You asked: "revenue rose 300 %"', refs: [], estimated: false }, []),
  ).toBe("You asked revenue rose 300 %")
})

it("omits unresolved observations and qualifies estimates even when the series has no labelled point or unit", () => {
  const item = CanonicalPageSchema.parse(chartPage).items[0]
  const chart = item.chart
  if (!chart) throw new Error("Expected a chart fixture")
  const series = chart.series[0]
  const point = { ...series.observations[0], x: { kind: "number" as const, value: 7 } }
  const unresolved = { ...series, unit: null, observations: [{ ...point, status: "unresolved" as const, y: 999 }] }
  const estimate = { ...series, unit: null, observations: [{ ...point, status: "interpolated" as const, y: 3 }] }
  const text = itemSummary({ ...item, chart: { ...chart, axes: [], series: [unresolved, estimate] } },
    {publisher:null, documentTitle:"Ranges", pageNo:1})
  expect(text).toContain("Policy Rate, 7: about 3, estimated from the chart")
  expect(text).not.toContain("999")
  expect(text).not.toContain("Change:")
})

it("speaks the estimate on a released derived value and stays silent for a trashed source", () => {
  const sentence = { id:"derived", text:"Change: -$20 million.", estimated:true, refs:[] }
  expect(spokenSentence(sentence,[])).toBe("Change: about -20 million dollars, estimated from the chart.")
  expect(spokenSentence({...sentence,inTrash:true},[])).toBe("")
})
