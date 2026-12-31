import type { CanonicalBox, CanonicalTable } from "../../../domain/canonical/page.schema"
import type { PathVRead } from "../../../domain/extraction/charts/path-v"
import type { TextGrid } from "../../../domain/extraction/tables/grid"

export type Stage2Status = "complete" | "partial" | "figures_only"

export interface TableExtraction {
  readonly status: Stage2Status
  readonly table: CanonicalTable | null
  readonly warnings: readonly string[]
}

export interface TableExtractor {
  extract(params: {
    readonly pdfPath: string
    readonly pageNo: number
    readonly bbox: CanonicalBox
    readonly caption: string | null
    // The `extract.table.cells` call: returns header spans for the grid, nothing else.
    readonly assignHeaders: (grid: TextGrid) => Promise<unknown>
  }): Promise<TableExtraction>
}

export interface PathVReader {
  read(params: { readonly pdfPath: string; readonly pageNo: number; readonly bbox: CanonicalBox }): Promise<PathVRead>
}
