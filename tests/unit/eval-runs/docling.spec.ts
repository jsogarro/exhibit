import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createCliDoclingRunner, doclingJsonToCells, type ExecFn } from "../../../eval/tables/docling"

const DOC = {
  tables: [
    {
      data: {
        table_cells: [
          { text: "Name", start_row_offset_idx: 0, start_col_offset_idx: 0, column_header: true, row_header: false },
          { text: "Growth (percent)", start_row_offset_idx: 0, start_col_offset_idx: 1, column_header: true, row_header: false },
          { text: "Banks", start_row_offset_idx: 1, start_col_offset_idx: 0, column_header: false, row_header: true },
          { text: "(2.4)", start_row_offset_idx: 1, start_col_offset_idx: 1, column_header: false, row_header: false },
          { text: "1,234", start_row_offset_idx: 2, start_col_offset_idx: 1, column_header: false, row_header: false },
          { text: "Funds", start_row_offset_idx: 2, start_col_offset_idx: 0, column_header: false, row_header: true },
        ],
      },
    },
  ],
}

describe("docling output mapping", () => {
  it("AC-97@M1: maps body cells to indexed cells with bound headers, numbers and signs", () => {
    const cells = doclingJsonToCells(DOC)
    expect(cells).toEqual([
      { rowIndex: 0, colIndex: 0, value: 2.4, rowHeaders: ["Banks"], colHeaders: ["Growth (percent)"], unit: null, sign: -1 },
      { rowIndex: 1, colIndex: 0, value: 1234, rowHeaders: ["Funds"], colHeaders: ["Growth (percent)"], unit: null, sign: 1 },
    ])
  })

  it("AC-97@M1: a document with no table maps to no cells", () => {
    expect(doclingJsonToCells({ tables: [] })).toEqual([])
  })
})

const missingExec: ExecFn = () => Promise.resolve({ code: 127, stdout: "" })

const extractExec: ExecFn = (_cmd, args) => {
  if (args.includes("--version")) return Promise.resolve({ code: 0, stdout: "ok" })
  const outDir = args[args.indexOf("--output") + 1]
  mkdirSync(outDir, { recursive: true })
  writeFileSync(path.join(outDir, "crop.json"), JSON.stringify(DOC))
  expect(args[0]).toBe("/tmp/crop.jpg")
  return Promise.resolve({ code: 0, stdout: "" })
}

describe("docling CLI runner", () => {
  it("AC-97@M1: isAvailable is false when neither the CLI nor the Python module exists", async () => {
    expect(await createCliDoclingRunner({ exec: missingExec }).isAvailable()).toBe(false)
  })

  it("AC-97@M1: falls back to the python module when the CLI is absent", async () => {
    const seen: string[] = []
    const exec: ExecFn = (cmd, args) => {
      seen.push([cmd, ...args].join(" "))
      return Promise.resolve(cmd === "python3" ? { code: 0, stdout: "docling 2.x" } : { code: 127, stdout: "" })
    }
    expect(await createCliDoclingRunner({ exec }).isAvailable()).toBe(true)
    expect(seen).toEqual(["docling --version", "python3 -m docling --version"])
  })

  it("AC-97@M1: extract runs docling on the crop and reads its json output", async () => {
    const runner = createCliDoclingRunner({ exec: extractExec })
    const res = await runner.extract({ tableId: "t", cropDescription: "", imagePath: "/tmp/crop.jpg" })
    expect((res.content as { cells: unknown[] }).cells).toHaveLength(2)
  })

  it("AC-97@M1: extract without a crop path fails loudly", async () => {
    const runner = createCliDoclingRunner({ exec: () => Promise.resolve({ code: 0, stdout: "" }) })
    await expect(runner.extract({ tableId: "t", cropDescription: "" })).rejects.toThrow(/imagePath/)
  })
})
