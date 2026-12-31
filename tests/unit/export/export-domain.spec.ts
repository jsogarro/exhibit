import { crc32 } from "node:zlib"

import sharp from "sharp"
import { describe, expect, it } from "vitest"

import type { CanonicalChart, CanonicalTable } from "../../../core/domain/canonical/page.schema"
import { buildCitationFilename, buildItemCitation } from "../../../core/domain/export/citation"
import { exportChartToDelimited, exportTableToDelimited, sanitizeSpreadsheetCell } from "../../../core/domain/export/csv"
import { computeCrc32, embedPngTextChunks, parsePngTextChunks } from "../../../core/domain/export/png-text"

describe("export domain modules", () => {
  it("builds citations and safe filenames with and without publisher/date", () => {
    const full = buildItemCitation({
      documentTitle: "Annual\nReport",
      publisher: "World Bank",
      editionDate: "2025-06-01",
      pageNo: 12,
      itemTitle: "GDP Growth",
      itemId: "itm_01J0000000000000000000001",
      itemVersionId: "itv_01J0000000000000000000001",
      itemUrl: "/v1/items/itm_01J0000000000000000000001",
      sourceLine: "Source: World Bank",
    })
    expect(full.text).toContain("GDP Growth")
    expect(full.text).toContain("Annual Report")
    expect(full.text).toContain("World Bank")
    expect(full.text).toContain("2025-06-01")
    expect(full.text).toContain("p. 12")

    const fname = buildCitationFilename(full.fields, "png")
    expect(fname).toBe("Annual-Report__World-Bank__2025-06-01__p12__GDP-Growth.png")

    const minimal = buildItemCitation({
      documentTitle: "Doc",
      publisher: null,
      editionDate: null,
      pageNo: 1,
      itemTitle: "",
      itemId: "itm_01J0000000000000000000002",
      itemVersionId: "itv_01J0000000000000000000002",
      itemUrl: "/v1/items/itm_01J0000000000000000000002",
      sourceLine: null,
    })
    expect(minimal.fields.itemTitle).toBe("itm_01J0000000000000000000002")
    expect(buildCitationFilename(minimal.fields, "csv")).toContain("p1")
    expect(buildCitationFilename({ ...minimal.fields, documentTitle: "!!!", publisher: "///", editionDate: "***", itemTitle: "???" }, "!!!")).toBe("p1.bin")
  })

  it("handles table and chart CSV/TSV edge cases including quoting, empty headers, scales, and missing cells", () => {
    const cit = buildItemCitation({
      documentTitle: "Edge Report", publisher: null, editionDate: null, pageNo: 3,
      itemTitle: "Edge", itemId: "itm_01J0000000000000000000009", itemVersionId: "itv_01J0000000000000000000009",
      itemUrl: "/v1/items/itm_01J0000000000000000000009", sourceLine: null,
    })
    const table: CanonicalTable = {
      nRows: 4, nCols: 3, headerRows: 2, headerCols: 1, unitNote: "USD thousands", extractionMethod: "text_layer",
      cells: [
        { id: "c00", row: 0, col: 0, rowSpan: 1, colSpan: 1, text: "", value: null, sign: "na", unit: null, rowHeaderIds: [], colHeaderIds: [], period: null, isHeader: true, isTotal: false, isEstimateInSource: false, footnoteRefs: [], status: "labelled" },
        { id: "c01", row: 0, col: 1, rowSpan: 1, colSpan: 1, text: "Revenue", value: null, sign: "na", unit: null, rowHeaderIds: [], colHeaderIds: [], isHeader: true, isTotal: false, isEstimateInSource: false, footnoteRefs: [], period: { end: "2024", granularity: "year", label: "FY24" }, status: "labelled" },
        { id: "c11", row: 1, col: 1, rowSpan: 1, colSpan: 1, text: "FY24", value: null, sign: "na", unit: null, rowHeaderIds: [], colHeaderIds: [], period: null, isHeader: true, isTotal: false, isEstimateInSource: false, footnoteRefs: [], status: "labelled" },
        { id: "c20", row: 2, col: 0, rowSpan: 1, colSpan: 1, text: 'Line "A",\nNorth', value: null, sign: "na", unit: null, rowHeaderIds: [], colHeaderIds: [], period: null, isHeader: false, isTotal: false, isEstimateInSource: false, footnoteRefs: [], status: "labelled" },
        { id: "c21", row: 2, col: 1, rowSpan: 1, colSpan: 1, text: "", value: 42, sign: "pos", unit: { symbol: "$", currency: "USD", scale: 1e6, kind: "currency" }, rowHeaderIds: [], colHeaderIds: [], period: null, isHeader: false, isTotal: false, isEstimateInSource: false, footnoteRefs: [], status: "labelled" },
        { id: "c22", row: 2, col: 2, rowSpan: 1, colSpan: 1, text: "", value: null, sign: "na", unit: null, rowHeaderIds: [], colHeaderIds: [], period: { end: "2025", granularity: "year", label: "FY25" }, isHeader: false, isTotal: false, isEstimateInSource: false, footnoteRefs: [], status: "unresolved" },
      ],
    }
    const tableCsv = exportTableToDelimited(table, cit, "csv")
    expect(tableCsv).toContain("Column 1")
    expect(tableCsv).toContain("Revenue / FY24 (USD $ millions)")
    expect(tableCsv).toContain("Col 3 (FY25, USD thousands)")
    expect(tableCsv).toContain('"Line ""A"",\nNorth",42,labelled,,unresolved')

    const sparseChart: CanonicalChart = {
      chartType: "line", panelCount: 1, extractionMethod: "vlm",
      axes: [
        { id: "x0", role: "x", panel: 0, scale: "linear", label: "Index", unit: { symbol: "pts", scale: 1, kind: "other" }, ticks: [] },
        { id: "y0", role: "y_left", panel: 0, scale: "linear", label: "Score", unit: { symbol: "%", scale: 1, kind: "percent" }, ticks: [] },
      ],
      series: [
        { id: "ser_01J0000000000000000000010", ordinal: 0, name: "S1", axisId: "y0", panel: 0, mark: "line", observations: [{ id: "o1", x: { kind: "number", value: 1 }, y: null, yText: "n/a", status: "unresolved", axisId: "y0" }] },
        { id: "ser_01J0000000000000000000011", ordinal: 1, name: "S2", axisId: "y0", panel: 0, mark: "line", observations: [{ id: "o2", x: { kind: "number", value: 2 }, y: null, status: "unresolved", axisId: "y0" }] },
      ],
    }
    const chartTsv = exportChartToDelimited(sparseChart, cit, "tsv")
    expect(chartTsv).toContain("Index (pts)\tS1 (%)\tS1 status\tS2 (%)\tS2 status")
    expect(chartTsv).toContain("1\tn/a\tunresolved\t\tunresolved")
    expect(chartTsv).toContain("2\t\tunresolved\t\tunresolved")

    const noAxisChart: CanonicalChart = {
      chartType: "bar", panelCount: 1, extractionMethod: "vlm", axes: [],
      series: [{ id: "ser_01J0000000000000000000012", ordinal: 0, name: "Plain", axisId: "y0", panel: 0, mark: "bar", observations: [{ id: "o3", x: { kind: "category", value: "A", label: "A" }, y: 1, status: "labelled", axisId: "y0" }] }],
    }
    expect(exportChartToDelimited(noAxisChart, cit, "csv")).toContain("X,Plain,Plain status")
  })

  it("sanitizes spreadsheet formula prefixes and exports charts to CSV and TSV", () => {
    expect(sanitizeSpreadsheetCell("=1+1")).toBe("'=1+1")
    expect(sanitizeSpreadsheetCell("+1")).toBe("'+1")
    expect(sanitizeSpreadsheetCell("-1")).toBe("'-1")
    expect(sanitizeSpreadsheetCell("@SUM(A1)")).toBe("'@SUM(A1)")
    expect(sanitizeSpreadsheetCell("\tcmd")).toBe("'\tcmd")
    expect(sanitizeSpreadsheetCell("\rcmd")).toBe("'\rcmd")
    expect(sanitizeSpreadsheetCell("plain")).toBe("plain")

    const chart: CanonicalChart = {
      chartType: "line",
      panelCount: 1,
      extractionMethod: "vlm",
      axes: [
        { id: "x0", role: "x", panel: 0, scale: "time", label: "Year", unit: null, ticks: [] },
        { id: "y0", role: "y_left", panel: 0, scale: "linear", label: "Rate", unit: { symbol: "%", scale: 1, kind: "percent" }, ticks: [] },
      ],
      series: [
        {
          id: "ser_01J0000000000000000000001",
          ordinal: 0,
          name: "Policy Rate",
          axisId: "y0",
          panel: 0,
          mark: "line",
          unit: { symbol: "%", scale: 1, kind: "percent" },
          observations: [
            { id: "o1", x: { kind: "time", value: "2024", label: "2024" }, y: 4.5, status: "labelled", axisId: "y0" },
            { id: "o2", x: { kind: "time", value: "2025", label: "2025" }, y: 3.75, status: "interpolated", axisId: "y0" },
          ],
        },
      ],
    }
    const cit = buildItemCitation({
      documentTitle: "Policy Report",
      publisher: "Central Bank",
      editionDate: "2025-01-01",
      pageNo: 2,
      itemTitle: "Rate",
      itemId: "itm_01J0000000000000000000001",
      itemVersionId: "itv_01J0000000000000000000001",
      itemUrl: "/v1/items/itm_01J0000000000000000000001",
      sourceLine: null,
    })

    const csv = exportChartToDelimited(chart, cit, "csv")
    expect(csv).toContain("Period (Year),Policy Rate (%),Policy Rate status")
    expect(csv).toContain("2024,4.5,labelled")
    expect(csv).toContain("2025,3.75,interpolated")
    expect(csv.trimEnd().split("\n").at(-1)).toMatch(/^Source,/)

    const tsv = exportChartToDelimited(chart, cit, "tsv")
    expect(tsv).toContain("Period (Year)\tPolicy Rate (%)\tPolicy Rate status")
  })

  it("embeds and parses PNG tEXt chunks matching node:zlib crc32", async () => {
    const sample = new Uint8Array([1, 2, 3, 4, 5, 6])
    expect(computeCrc32(sample)).toBe(crc32(sample) >>> 0)

    const png = new Uint8Array(
      await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } } })
        .png()
        .toBuffer(),
    )
    const embedded = embedPngTextChunks(
      png,
      [{ keyword: "Citation", text: "Rate - Report (CB, 2025), p. 2" }],
      (b) => crc32(b),
    )
    const parsed = parsePngTextChunks(embedded, (b) => crc32(b))
    expect(parsed).toEqual([
      { keyword: "Citation", text: "Rate - Report (CB, 2025), p. 2", crcValid: true },
    ])

    expect(embedPngTextChunks(png, [])).toBe(png)
    expect(() => embedPngTextChunks(new Uint8Array([1, 2, 3]), [{ keyword: "A", text: "B" }])).toThrow()
    expect(() => embedPngTextChunks(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), [{ keyword: "A", text: "B" }])).toThrow()
    expect(() => parsePngTextChunks(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]))).toThrow()
    expect(() => parsePngTextChunks(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 99, 84, 69, 88, 116, 0, 0, 0, 0]))).toThrow()
  })
})
