import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createPopplerGridTableExtractor } from "../../../core/adapters/extraction-table-poppler-grid"
import { createPopplerPdfProcessor } from "../../../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "../../../core/adapters/pdf-poppler/sandbox"
import { linkContinuations } from "../../../core/domain/extraction/tables/continuation"
import type { Id } from "../../../core/domain/ids"
import {
  SPANNING_TABLE_BBOX,
  TWO_PAGE_BBOXES,
  TWO_PAGE_FIRST_ROWS,
  TWO_PAGE_SECOND_ROWS,
  spanningHeaderTablePdf,
  twoPageTablePdf,
} from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"

const FIXTURES = path.join(import.meta.dirname, "../../fixtures/stage2")
const RECORDED = JSON.parse(readFileSync(path.join(FIXTURES, "recordings/header-spans.json"), "utf8")) as Record<string, unknown>
const GOLDEN = JSON.parse(readFileSync(path.join(FIXTURES, "spanning-table.golden.json"), "utf8")) as {
  unit: unknown; headerRows: number; headerCols: number; nRows: number; nCols: number
  cells: { id: string; period: string; [k: string]: unknown }[]
  placeholders: { id: string; [k: string]: unknown }[]
}
const ITV_A = "itv_01ARZ3NDEKTSV4RRFFQ69G5FAA" as Id<"itv">
const ITV_B = "itv_01ARZ3NDEKTSV4RRFFQ69G5FAB" as Id<"itv">

let dir = ""
const extractor = createPopplerGridTableExtractor({ pdf: createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner() }) })

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cs-stage2-tables-"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writePdf(name: string, bytes: Uint8Array): string {
  const p = path.join(dir, name)
  writeFileSync(p, bytes)
  return p
}

describe("stage 2 tables (Poppler grid + header spans)", () => {
  it("AC-61: a spanning-header table yields header ids, period and unit for every numeric cell equal to the golden JSON", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfPath = writePdf("spanning.pdf", spanningHeaderTablePdf())
    const calls: unknown[] = []
    const out = await extractor.extract({
      pdfPath, pageNo: 1, bbox: SPANNING_TABLE_BBOX, caption: null,
      assignHeaders: (grid) => {
        calls.push(grid)
        return Promise.resolve(RECORDED["spanning-table"])
      },
    })
    expect(calls).toHaveLength(1)
    expect(out.status).toBe("complete")
    const table = out.table
    if (table === null) throw new Error("no table")
    expect({ headerRows: table.headerRows, headerCols: table.headerCols, nRows: table.nRows, nCols: table.nCols, method: table.extractionMethod })
      .toEqual({ headerRows: GOLDEN.headerRows, headerCols: GOLDEN.headerCols, nRows: GOLDEN.nRows, nCols: GOLDEN.nCols, method: "text_layer" })

    const byId = new Map(table.cells.map((c) => [c.id, c]))
    for (const want of GOLDEN.cells) {
      const got = byId.get(want.id)
      expect(got && {
        id: got.id, text: got.text, value: got.value, sign: got.sign, rowHeaderIds: got.rowHeaderIds, colHeaderIds: got.colHeaderIds,
        period: got.period?.label, isTotal: got.isTotal, unit: got.unit,
      }).toEqual({ ...want, unit: GOLDEN.unit })
    }
    for (const want of GOLDEN.placeholders) {
      const got = byId.get(want.id)
      expect(got && { id: got.id, text: got.text, value: got.value, sign: got.sign, unit: got.unit }).toEqual(want)
    }
    // header spans come from the recorded call: "2023" covers both of its quarter columns
    expect(byId.get("r0c1")).toMatchObject({ isHeader: true, colSpan: 2, text: "2023" })
    expect(byId.has("r0c2")).toBe(false)
    // the body text below the table carries 17.5; it must not be in the grid
    expect(table.cells.some((c) => c.text.includes("17.5"))).toBe(false)
  })

  it("AC-61: a two-page table becomes one logical table with continuation links", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfPath = writePdf("two-page.pdf", twoPageTablePdf())
    const parts = await Promise.all([1, 2].map((pageNo) => extractor.extract({
      pdfPath, pageNo, bbox: TWO_PAGE_BBOXES[pageNo - 1], caption: null,
      assignHeaders: () => Promise.resolve(RECORDED["two-page-table"]),
    })))
    const [first, second] = parts.map((p) => {
      if (p.table === null) throw new Error("no table")
      return p.table
    })
    expect([first.nRows, second.nRows]).toEqual([TWO_PAGE_FIRST_ROWS + 1, TWO_PAGE_SECOND_ROWS + 1])

    const linked = linkContinuations([
      { itemVersionId: ITV_A, pageNo: 1, bbox: TWO_PAGE_BBOXES[0], table: first },
      { itemVersionId: ITV_B, pageNo: 2, bbox: TWO_PAGE_BBOXES[1], table: second },
    ])
    expect(linked.map((t) => [t.continuesFrom ?? null, t.continuesTo ?? null])).toEqual([[null, ITV_B], [ITV_A, null]])

    const rowHeaders = linked.flatMap((t) => t.cells.filter((c) => c.col === 0 && c.row >= t.headerRows).map((c) => c.text))
    expect(rowHeaders).toEqual(Array.from({ length: TWO_PAGE_FIRST_ROWS + TWO_PAGE_SECOND_ROWS }, (_, i) => `Country${String(i + 1)}`))
    // the continued part's cells keep the first part's column headers' text
    expect(second.cells.find((c) => c.id === "r0c2")?.text).toBe("2023")
  })
})
