import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import type { DoclingRunner, TableExtractionInput } from "./methods"
import type { TableCell } from "./metrics"

export interface ExecResult {
  readonly code: number
  readonly stdout: string
}
export type ExecFn = (cmd: string, args: readonly string[]) => Promise<ExecResult>

interface DoclingCell {
  readonly text?: string
  readonly start_row_offset_idx: number
  readonly start_col_offset_idx: number
  readonly column_header?: boolean
  readonly row_header?: boolean
}

const DOCLING_TIMEOUT_MS = 180_000
const NUMBER_RE = /^\(?[-–−]?\$?\d[\d,]*(?:\.\d+)?\)?%?$/

function defaultExec(cmd: string, args: readonly string[]): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: DOCLING_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      const failed = typeof err?.code === "number" ? err.code : 127
      resolve({ code: err ? failed : 0, stdout })
    })
  })
}

function parseValue(raw: string): { value: string | number | null; sign?: 1 | -1 } {
  const text = raw.trim()
  if (text === "") {
    return { value: null }
  }
  if (!NUMBER_RE.test(text)) {
    return { value: text }
  }
  const negative = text.startsWith("(") || /^[-–−]/.test(text.replace(/^\(/, ""))
  const num = Number(text.replace(/[()$,%\-–−]/g, ""))
  return { value: num, sign: negative ? -1 : 1 }
}

function texts(cells: readonly DoclingCell[]): string[] {
  return cells.map((c) => (c.text ?? "").trim())
}

// Gold indexes body cells after the header rows and row-header columns, so the same offsets are removed here.
export function doclingJsonToCells(doc: unknown): TableCell[] {
  const cells = ((doc as { tables?: { data?: { table_cells?: DoclingCell[] } }[] }).tables?.[0]?.data?.table_cells) ?? []
  const colHeaderCells = cells.filter((c) => c.column_header === true)
  const rowHeaderCells = cells.filter((c) => c.row_header === true && c.column_header !== true)
  const headerRows = new Set(colHeaderCells.map((c) => c.start_row_offset_idx))
  const headerCols = new Set(rowHeaderCells.map((c) => c.start_col_offset_idx))
  const rowOffset = headerRows.size
  const colOffset = headerCols.size
  const body = cells.filter((c) => c.column_header !== true && c.row_header !== true)
  const out: TableCell[] = []
  for (const cell of body) {
    const parsed = parseValue(cell.text ?? "")
    out.push({
      rowIndex: cell.start_row_offset_idx - rowOffset,
      colIndex: cell.start_col_offset_idx - colOffset,
      value: parsed.value,
      rowHeaders: texts(rowHeaderCells.filter((h) => h.start_row_offset_idx === cell.start_row_offset_idx).toSorted((a, b) => a.start_col_offset_idx - b.start_col_offset_idx)),
      colHeaders: texts(colHeaderCells.filter((h) => h.start_col_offset_idx === cell.start_col_offset_idx).toSorted((a, b) => a.start_row_offset_idx - b.start_row_offset_idx)),
      unit: null,
      ...(parsed.sign === undefined ? {} : { sign: parsed.sign }),
    })
  }
  return out.toSorted((a, b) => a.rowIndex - b.rowIndex || a.colIndex - b.colIndex)
}

export function createCliDoclingRunner(deps: { readonly exec?: ExecFn } = {}): DoclingRunner {
  const exec = deps.exec ?? defaultExec
  let command: readonly string[] | null | undefined
  const resolveCommand = async (): Promise<readonly string[] | null> => {
    if (command !== undefined) {
      return command
    }
    const candidates: readonly (readonly string[])[] = [["docling"], ["python3", "-m", "docling"]]
    command = null
    for (const candidate of candidates) {
      const probe = await exec(candidate[0], [...candidate.slice(1), "--version"])
      if (probe.code === 0) {
        command = candidate
        break
      }
    }
    return command
  }
  return {
    async isAvailable() {
      return (await resolveCommand()) !== null
    },
    async extract(input: TableExtractionInput) {
      if (!input.imagePath) {
        throw new Error("Docling extract needs imagePath (the table crop)")
      }
      const cmd = await resolveCommand()
      if (!cmd) {
        throw new Error("Docling is not installed")
      }
      const outDir = mkdtempSync(path.join(os.tmpdir(), "w10l-docling-"))
      const started = Date.now()
      try {
        const run = await exec(cmd[0], [...cmd.slice(1), input.imagePath, "--to", "json", "--output", outDir])
        if (run.code !== 0) {
          throw new Error(`docling exited with code ${String(run.code)}`)
        }
        const name = `${path.basename(input.imagePath, path.extname(input.imagePath))}.json`
        const doc = JSON.parse(readFileSync(path.join(outDir, name), "utf8")) as unknown
        return { content: { cells: doclingJsonToCells(doc) }, latencyMs: Date.now() - started }
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
    },
  }
}
