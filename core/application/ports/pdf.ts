import { readFileSync } from "node:fs"

import type { BoundingBox } from "../../domain/extraction/stage1/prompt"
import type { PageWordBox, PageWordLayout } from "../../domain/extraction/stage1/tables"
import { hasPdfMagic, type PageBox, type RejectCode } from "../../domain/ingest/caps"
import type { SandboxLevel } from "./sandbox"

export interface PdfPreflightInfo {
  readonly pageCount: number
  readonly encrypted: boolean
  readonly pageSizes: ReadonlyMap<number, PageBox>
  readonly sandboxLevel: SandboxLevel
}

export interface PdfPreflightOptions {
  readonly maxPages?: number
  readonly maxPagePoints?: number
  readonly timeoutMs?: number
}

export interface RenderedPageFile {
  readonly page: number
  readonly jpegPath: string
  readonly sizeBytes: number
}

export interface PdfRenderOptions {
  readonly firstPage?: number
  readonly lastPage?: number
  readonly chunkSize?: number
  readonly dpi?: number
  readonly timeoutMs?: number
}

export class PdfPreflightError extends Error {
  readonly code: RejectCode
  readonly sandboxLevel: SandboxLevel

  constructor(code: RejectCode, message: string, sandboxLevel: SandboxLevel = "limited") {
    super(message)
    this.name = "PdfPreflightError"
    this.code = code
    this.sandboxLevel = sandboxLevel
  }
}

export interface PdfProcessor {
  preflight(pdfPath: string, options?: PdfPreflightOptions): Promise<PdfPreflightInfo>
  renderPages(
    pdfPath: string,
    outDir: string,
    options?: PdfRenderOptions,
  ): Promise<readonly RenderedPageFile[]>
  extractText(pdfPath: string, options?: { readonly timeoutMs?: number }): Promise<readonly string[]>
  renderPageGrayPixels(
    pdfPath: string,
    page: number,
    options?: { readonly timeoutMs?: number },
  ): Promise<Uint8Array | null>
  extractPageGraphicBoxes?(
    pdfPath: string,
    page: number,
    options?: { readonly timeoutMs?: number },
  ): Promise<readonly BoundingBox[] | null>
  extractPageWordBoxes?(
    pdfPath: string,
    page: number,
    options?: { readonly timeoutMs?: number },
  ): Promise<readonly PageWordBox[] | null>
  extractPageWordLayout?(
    pdfPath: string,
    page: number,
    options?: { readonly timeoutMs?: number },
  ): Promise<PageWordLayout | null>
}

function parseFakePdfBox(text: string): PageBox {
  const m = /\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/.exec(text)
  if (!m) {
    return { w: 612, h: 792 }
  }
  return {
    w: Math.abs(Number(m[3]) - Number(m[1])),
    h: Math.abs(Number(m[4]) - Number(m[2])),
  }
}

export function createFakePdfProcessor(options: { readonly sandboxLevel?: SandboxLevel } = {}): PdfProcessor {
  const sandboxLevel: SandboxLevel = options.sandboxLevel ?? "limited"

  return {
    preflight(pdfPath, preflightOpts = {}) {
      let bytes: Uint8Array
      try {
        bytes = new Uint8Array(readFileSync(pdfPath))
      } catch {
        return Promise.reject(new PdfPreflightError("unreadable", "Cannot read PDF", sandboxLevel))
      }
      if (!hasPdfMagic(bytes)) {
        return Promise.reject(new PdfPreflightError("not_pdf", "File is not a PDF", sandboxLevel))
      }
      const text = Buffer.from(bytes).toString("latin1")
      if (!text.includes("%%EOF")) {
        return Promise.reject(new PdfPreflightError("unreadable", "Truncated or corrupt PDF", sandboxLevel))
      }
      if (text.includes("/Encrypt")) {
        return Promise.reject(new PdfPreflightError("encrypted", "PDF is encrypted", sandboxLevel))
      }
      const countMatch = /\/Count\s+(\d+)/.exec(text)
      const pageCount = countMatch ? Number(countMatch[1]) : 0
      if (pageCount <= 0) {
        return Promise.reject(new PdfPreflightError("zero_pages", "PDF has zero pages", sandboxLevel))
      }
      const maxPages = preflightOpts.maxPages ?? 1000
      if (pageCount > maxPages) {
        return Promise.reject(
          new PdfPreflightError("too_many_pages", `Page count ${String(pageCount)} exceeds cap`, sandboxLevel),
        )
      }
      const box = parseFakePdfBox(text)
      const maxPagePoints = preflightOpts.maxPagePoints ?? 3000
      if (box.w > maxPagePoints || box.h > maxPagePoints) {
        return Promise.reject(
          new PdfPreflightError("page_too_large", "Page dimensions exceed cap", sandboxLevel),
        )
      }
      const sizes = new Map<number, PageBox>()
      for (let p = 1; p <= pageCount; p += 1) {
        sizes.set(p, box)
      }
      return Promise.resolve({ pageCount, encrypted: false, pageSizes: sizes, sandboxLevel })
    },
    renderPages: () => Promise.resolve([]),
    extractText: () => Promise.resolve([]),
    renderPageGrayPixels: () => Promise.resolve(null),
  }
}
