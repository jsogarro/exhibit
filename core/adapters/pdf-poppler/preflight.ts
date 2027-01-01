import { closeSync, existsSync, openSync, readSync } from "node:fs"

import { hasPdfMagic, type PageBox } from "../../domain/ingest/caps"
import {
  PdfPreflightError,
  type PdfPreflightInfo,
  type PdfPreflightOptions,
  type PdfProcessor,
} from "../../application/ports/pdf"
import { SandboxError, type SandboxLevel, type SandboxRunner } from "../../application/ports/sandbox"
import {
  extractPageGraphicBoxesSandboxed,
  extractPageWordBoxesSandboxed,
  extractPageWordLayoutSandboxed,
  extractTextSandboxed,
  renderPageGrayPixelsSandboxed,
  renderPagesSandboxed,
} from "./render"

export type PageSize = PageBox

// Ported from d816987:lib/ingest/render.ts:49-56 (blame-checked: 100% owner)
export function pdfPageCount(text: string): number | null {
  const match = /^Pages:\s+(\d+)/m.exec(text)
  if (!match) return null
  const count = Number(match[1])
  return Number.isSafeInteger(count) && count > 0 ? count : null
}

// Ported from d816987:lib/ingest/render.ts:58-81 (blame-checked: 100% owner)
export function pageSizes(text: string): Map<number, PageSize> {
  const rawSizes = new Map<number, PageSize>()
  const rotations = new Map<number, number>()
  for (const line of text.split(/\r?\n/)) {
    const sizeMatch = /^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/.exec(line)
    if (sizeMatch) {
      rawSizes.set(Number(sizeMatch[1]), { w: Number(sizeMatch[2]), h: Number(sizeMatch[3]) })
      continue
    }
    const rotMatch = /^Page\s+(\d+)\s+rot:\s+(\d+)/.exec(line)
    if (rotMatch) rotations.set(Number(rotMatch[1]), Number(rotMatch[2]))
  }
  const result = new Map<number, PageSize>()
  for (const [page, size] of rawSizes) {
    const rot = (rotations.get(page) ?? 0) % 360
    const swapped = rot === 90 || rot === 270
    result.set(page, swapped ? { w: size.h, h: size.w } : size)
  }
  return result
}

function parseRawPageCount(text: string): number | null {
  const match = /^Pages:\s+(\d+)/m.exec(text)
  if (!match) return null
  const count = Number(match[1])
  return Number.isSafeInteger(count) && count >= 0 ? count : null
}

function readLeadingBytes(pdfPath: string, count: number): Uint8Array | null {
  if (!existsSync(pdfPath)) return null
  const fd = openSync(pdfPath, "r")
  try {
    const buf = Buffer.alloc(count)
    const n = readSync(fd, buf, 0, count, 0)
    return new Uint8Array(buf.subarray(0, n))
  } finally {
    closeSync(fd)
  }
}

function classifyPdfInfoError(err: unknown, level: SandboxLevel): never {
  if (err instanceof SandboxError) {
    if (err.code === "sandbox_binary_missing") throw err
    if (err.code === "sandbox_timeout") throw new PdfPreflightError("unreadable", "PDF inspection timed out", level)
    const stderr = err.stderr ?? ""
    if (/incorrect password|encrypted/i.test(stderr)) {
      throw new PdfPreflightError("encrypted", "Encrypted PDFs are not supported", level)
    }
    if (/invalid page count 0|last page \(0\)|page count is 0/i.test(stderr)) {
      throw new PdfPreflightError("zero_pages", "PDF contains zero pages", level)
    }
  }
  throw new PdfPreflightError("unreadable", "PDF could not be inspected", level)
}

async function runPdfInfoChecked(params: {
  readonly sandbox: SandboxRunner
  readonly args: readonly string[]
  readonly limits?: { readonly timeoutMs: number }
  readonly level: SandboxLevel
}): Promise<string> {
  try {
    const res = await params.sandbox.exec("pdfinfo", params.args, { limits: params.limits })
    return res.stdout
  } catch (err) {
    classifyPdfInfoError(err, params.level)
  }
}

async function inspectPdf(
  sandbox: SandboxRunner,
  pdfPath: string,
  options: PdfPreflightOptions = {},
): Promise<PdfPreflightInfo> {
  const level = await sandbox.probe()
  const head = readLeadingBytes(pdfPath, 5)
  if (!head) throw new PdfPreflightError("unreadable", "PDF file is unreadable", level)
  if (!hasPdfMagic(head)) throw new PdfPreflightError("not_pdf", "File does not begin with %PDF- magic bytes", level)

  const limits = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }
  const headerText = await runPdfInfoChecked({ sandbox, args: [pdfPath], limits, level })
  if (/^Encrypted:\s+yes\b/im.test(headerText)) {
    throw new PdfPreflightError("encrypted", "Encrypted PDFs are not supported", level)
  }
  const rawCount = parseRawPageCount(headerText)
  if (rawCount === null) throw new PdfPreflightError("unreadable", "Could not determine PDF page count", level)
  if (rawCount === 0) throw new PdfPreflightError("zero_pages", "PDF contains zero pages", level)

  const maxPages = options.maxPages ?? 1000
  if (rawCount > maxPages) {
    throw new PdfPreflightError("too_many_pages", `PDF has ${String(rawCount)} pages, exceeding cap of ${String(maxPages)}`, level)
  }

  const detailedText = await runPdfInfoChecked({ sandbox, args: ["-f", "1", "-l", String(rawCount), pdfPath], limits, level })
  const sizes = pageSizes(detailedText)
  const maxPagePoints = options.maxPagePoints ?? 3000
  for (const dim of sizes.values()) {
    if (dim.w > maxPagePoints || dim.h > maxPagePoints) {
      throw new PdfPreflightError("page_too_large", `PDF page dimensions exceed ${String(maxPagePoints)} pt cap`, level)
    }
  }
  return { pageCount: rawCount, encrypted: false, pageSizes: sizes, sandboxLevel: level }
}

export function createPopplerPreflight(deps: { readonly sandbox: SandboxRunner }): {
  readonly preflight: PdfProcessor["preflight"]
} {
  return { preflight: (pdfPath, options) => inspectPdf(deps.sandbox, pdfPath, options) }
}

export function createPopplerPdfProcessor(deps: { readonly sandbox: SandboxRunner }): PdfProcessor {
  return {
    preflight: (pdfPath, options) => inspectPdf(deps.sandbox, pdfPath, options),
    renderPages: (pdfPath, outDir, options) =>
      renderPagesSandboxed({ sandbox: deps.sandbox, pdfPath, outDir, options }),
    extractText: (pdfPath, options) => extractTextSandboxed(deps.sandbox, pdfPath, options),
    renderPageGrayPixels: (pdfPath, page, options) =>
      renderPageGrayPixelsSandboxed({ sandbox: deps.sandbox, pdfPath, page, options }),
    extractPageGraphicBoxes: (pdfPath, page, options) =>
      extractPageGraphicBoxesSandboxed({ sandbox: deps.sandbox, pdfPath, page, options }),
    extractPageWordBoxes: (pdfPath, page, options) =>
      extractPageWordBoxesSandboxed({ sandbox: deps.sandbox, pdfPath, page, options }),
    extractPageWordLayout: (pdfPath, page, options) =>
      extractPageWordLayoutSandboxed({ sandbox: deps.sandbox, pdfPath, page, options }),
  }
}
