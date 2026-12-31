import type { PathVReader } from "../../application/extraction/stage2/ports"
import type { PdfProcessor } from "../../application/ports/pdf"
import type { SandboxRunner } from "../../application/ports/sandbox"
import { readVectorChart } from "../../domain/extraction/charts/path-v"
import { extractPageVectorsSandboxed } from "../pdf-poppler/vector"

// Path V (Q11): vector paths from `pdftocairo -svg`, tick and category text from `pdftotext -bbox`, both in the sandbox.
export function createPathVReader(deps: { readonly sandbox: SandboxRunner; readonly pdf: Pick<PdfProcessor, "extractPageWordBoxes"> }): PathVReader {
  return {
    async read({ pdfPath, pageNo, bbox }) {
      const page = await extractPageVectorsSandboxed({ sandbox: deps.sandbox, pdfPath, page: pageNo })
      if (page === null) return { ok: false, reason: "no_vector_data" }
      const words = (await deps.pdf.extractPageWordBoxes?.(pdfPath, pageNo)) ?? null
      return readVectorChart(page, words, bbox)
    },
  }
}
