import type { TableExtraction, TableExtractor } from "../../application/extraction/stage2/ports"
import type { PdfProcessor } from "../../application/ports/pdf"
import { buildGrid } from "../../domain/extraction/tables/grid"
import { assembleTable } from "../../domain/extraction/tables/headers"
import { parseUnitNote } from "../../domain/extraction/units"
import { validateTable } from "../../domain/extraction/validators"

const figuresOnly = (reason: string): TableExtraction => ({ status: "figures_only", table: null, warnings: [reason] })

// P2b's Poppler grid: cells from `pdftotext -bbox` word boxes inside the item's box; the model assigns header spans only.
export function createPopplerGridTableExtractor(deps: { readonly pdf: Pick<PdfProcessor, "extractPageWordBoxes"> }): TableExtractor {
  return {
    async extract({ pdfPath, pageNo, bbox, caption, assignHeaders }) {
      const words = (await deps.pdf.extractPageWordBoxes?.(pdfPath, pageNo)) ?? null
      if (words === null || words.length === 0) return figuresOnly("no_text_layer")
      const grid = buildGrid(words, bbox)
      if (grid === null) return figuresOnly("no_grid")
      const unitNote = [...grid.caption, caption ?? ""].find((t) => parseUnitNote(t) !== null) ?? null
      const assembled = assembleTable(grid, await assignHeaders(grid), {
        unit: unitNote === null ? null : parseUnitNote(unitNote),
        unitNote,
        prov: { method: "text_layer" },
      })
      if (!assembled.ok) return figuresOnly(assembled.reason)
      const checked = validateTable(assembled.table)
      return { status: checked.status, table: checked.status === "figures_only" ? null : assembled.table, warnings: checked.warnings }
    },
  }
}
