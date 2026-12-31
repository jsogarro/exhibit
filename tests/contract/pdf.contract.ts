import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createPopplerPdfProcessor } from "../../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "../../core/adapters/pdf-poppler/sandbox"
import { createFakePdfProcessor, type PdfProcessor } from "../../core/application/ports/pdf"
import { generateEncryptedPdf, generateNonPdfBytes, generateOversizedPagePdf, generateValidPdf, generateZeroPagePdf } from "../fixtures/pdf-gen"
import { requirePoppler } from "../helpers/require-poppler"

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

function runPdfContract(name: string, create: () => PdfProcessor, needsPoppler: boolean): void {
  describe(`PdfProcessor contract (${name})`, () => {
    it("preflights a valid PDF and returns pageCount, dimensions, and sandboxLevel", async (ctx) => {
      if (needsPoppler && !requirePoppler(ctx)) return
      const dir = tempDir("pdf-contract-")
      const pdfPath = path.join(dir, "valid.pdf")
      writeFileSync(pdfPath, generateValidPdf({ pages: 2, widthPt: 612, heightPt: 792 }))

      const info = await create().preflight(pdfPath, { maxPages: 1000, maxPagePoints: 3000 })
      expect(info.pageCount).toBe(2)
      expect(info.encrypted).toBe(false)
      expect(info.pageSizes.get(1)).toEqual({ w: 612, h: 792 })
      expect(["full", "limited"]).toContain(info.sandboxLevel)
    })

    it("rejects non-PDF, zero-page, encrypted, and oversized-page PDFs with typed codes", async (ctx) => {
      if (needsPoppler && !requirePoppler(ctx)) return
      const dir = tempDir("pdf-contract-err-")
      const proc = create()

      const nonPdf = path.join(dir, "bad.pdf")
      writeFileSync(nonPdf, generateNonPdfBytes())
      await expect(proc.preflight(nonPdf)).rejects.toMatchObject({ code: "not_pdf" })

      const zero = path.join(dir, "zero.pdf")
      writeFileSync(zero, generateZeroPagePdf())
      await expect(proc.preflight(zero)).rejects.toMatchObject({ code: "zero_pages" })

      const enc = path.join(dir, "enc.pdf")
      writeFileSync(enc, generateEncryptedPdf())
      await expect(proc.preflight(enc)).rejects.toMatchObject({ code: "encrypted" })

      const huge = path.join(dir, "huge.pdf")
      writeFileSync(huge, generateOversizedPagePdf(4000, 4000))
      await expect(proc.preflight(huge, { maxPagePoints: 3000 })).rejects.toMatchObject({ code: "page_too_large" })
    })
  })
}

runPdfContract("fake", () => createFakePdfProcessor(), false)
runPdfContract(
  "poppler",
  () => createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) }),
  true,
)
