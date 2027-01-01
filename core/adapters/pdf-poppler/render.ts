import { mkdirSync, readdirSync, statSync } from "node:fs"
import * as path from "node:path"

import { extractSvgGraphicBoxes } from "../../domain/extraction/stage1/graphics"
import type { BoundingBox } from "../../domain/extraction/stage1/prompt"
import { extractBboxPageLayout, type PageWordBox, type PageWordLayout } from "../../domain/extraction/stage1/tables"
import type { PdfRenderOptions, RenderedPageFile } from "../../application/ports/pdf"
import { SandboxError, type SandboxRunner } from "../../application/ports/sandbox"

export const RENDER_DPI = 120
export const BLANK_PAGE_STDDEV_MAX = 2
export const DEFAULT_RENDER_CHUNK_SIZE = 25

// Ported from d816987:lib/ingest/render.ts:28-47 (blame-checked: 100% owner)
export function pageNumber(filename: string): number | null {
  const match = /-(\d+)\.jpg$/i.exec(filename)
  return match ? Number(match[1]) : null
}

export function splitPages(text: string): string[] {
  const parts = text.split("\f")
  if (parts.length > 1 && parts[parts.length - 1] === "") {
    parts.pop()
  }
  return parts
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
}

function skipCommentLine(buf: Uint8Array, startIdx: number): number {
  let i = startIdx
  while (i < buf.length && buf[i] !== 0x0a) i += 1
  return i
}

function skipWhitespaceAndComments(buf: Uint8Array, startIdx: number): number {
  let i = startIdx
  while (i < buf.length) {
    while (i < buf.length && isAsciiWhitespace(buf[i])) i += 1
    if (i < buf.length && buf[i] === 0x23) {
      i = skipCommentLine(buf, i)
      continue
    }
    break
  }
  return i
}

// Ported from d816987:lib/ingest/render.ts:191-255 (blame-checked: 100% owner)
export function parsePgmPixels(buf: Uint8Array): Uint8Array | null {
  let i = 0
  const tokens: string[] = []
  while (tokens.length < 4 && i < buf.length) {
    i = skipWhitespaceAndComments(buf, i)
    const start = i
    while (i < buf.length && !isAsciiWhitespace(buf[i]) && buf[i] !== 0x23) i += 1
    if (i > start) tokens.push(Buffer.from(buf.subarray(start, i)).toString("ascii"))
  }
  if (tokens.length < 4 || tokens[0] !== "P5" || i >= buf.length || !isAsciiWhitespace(buf[i])) {
    return null
  }
  const width = Number(tokens[1])
  const height = Number(tokens[2])
  const maxVal = Number(tokens[3])
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || maxVal !== 255) {
    return null
  }
  const offset = i + 1
  const expectedLen = width * height
  return offset + expectedLen > buf.length ? null : buf.subarray(offset, offset + expectedLen)
}

export function pixelStdDev(pixels: Uint8Array): number {
  if (pixels.length === 0) return 0
  let sum = 0
  for (const px of pixels) sum += px
  const mean = sum / pixels.length
  let sqDiff = 0
  for (const px of pixels) {
    const diff = px - mean
    sqDiff += diff * diff
  }
  return Math.sqrt(sqDiff / pixels.length)
}

export function isBlankPage(
  pageText: string,
  pixels: Uint8Array,
  maxStdDev: number = BLANK_PAGE_STDDEV_MAX,
): boolean {
  if (pageText.trim().length > 0 || pixels.length === 0) return false
  return pixelStdDev(pixels) <= maxStdDev
}

// Ported from d816987:lib/ingest/render.ts:145-168, running through sandboxedExec in chunks of 25 pages (A§7.6)
export async function renderPagesSandboxed(params: {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly outDir: string
  readonly options?: PdfRenderOptions
}): Promise<readonly RenderedPageFile[]> {
  const { sandbox, pdfPath, outDir, options = {} } = params
  mkdirSync(outDir, { recursive: true })
  const dpi = options.dpi ?? RENDER_DPI
  const chunkSize = options.chunkSize ?? DEFAULT_RENDER_CHUNK_SIZE
  const prefix = path.join(outDir, "page")
  const limits = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }

  if (options.firstPage === undefined || options.lastPage === undefined) {
    const args = [
      "-r", String(dpi), "-cropbox", "-jpeg",
      ...(options.firstPage === undefined ? [] : ["-f", String(options.firstPage)]),
      ...(options.lastPage === undefined ? [] : ["-l", String(options.lastPage)]),
      pdfPath, prefix,
    ]
    await sandbox.exec("pdftoppm", args, { outDir, limits })
  } else {
    for (let start = options.firstPage; start <= options.lastPage; start += chunkSize) {
      const end = Math.min(options.lastPage, start + chunkSize - 1)
      const args = ["-r", String(dpi), "-cropbox", "-jpeg", "-f", String(start), "-l", String(end), pdfPath, prefix]
      await sandbox.exec("pdftoppm", args, { outDir, limits })
    }
  }

  return readdirSync(outDir)
    .map((name) => ({ name, page: pageNumber(name) }))
    .filter((entry): entry is { name: string; page: number } => entry.page !== null)
    .toSorted((a, b) => a.page - b.page)
    .map((entry) => {
      const jpegPath = path.join(outDir, entry.name)
      return { page: entry.page, jpegPath, sizeBytes: statSync(jpegPath).size }
    })
}

export async function extractTextSandboxed(
  sandbox: SandboxRunner,
  pdfPath: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<readonly string[]> {
  const limits = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }
  const res = await sandbox.exec("pdftotext", ["-layout", pdfPath, "-"], { limits })
  return splitPages(res.stdout)
}

export async function renderPageGrayPixelsSandboxed(params: {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly page: number
  readonly options?: { readonly timeoutMs?: number }
}): Promise<Uint8Array | null> {
  const { sandbox, pdfPath, page, options = {} } = params
  const limits = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }
  try {
    const res = await sandbox.execBuffer(
      "pdftoppm",
      ["-r", String(RENDER_DPI), "-cropbox", "-gray", "-f", String(page), "-l", String(page), pdfPath],
      { limits },
    )
    return parsePgmPixels(res.stdout)
  } catch (err) {
    if (err instanceof SandboxError) return null
    throw err
  }
}

export async function extractPageGraphicBoxesSandboxed(params: {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly page: number
  readonly options?: { readonly timeoutMs?: number }
}): Promise<readonly BoundingBox[] | null> {
  const { sandbox, pdfPath, page, options = {} } = params
  const limits = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }
  try {
    const res = await sandbox.exec(
      "pdftocairo",
      ["-svg", "-f", String(page), "-l", String(page), pdfPath, "-"],
      { limits },
    )
    return extractSvgGraphicBoxes(res.stdout)
  } catch (err) {
    if (err instanceof SandboxError) return null
    throw err
  }
}

export async function extractPageWordLayoutSandboxed(params: {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly page: number
  readonly options?: { readonly timeoutMs?: number }
}): Promise<PageWordLayout | null> {
  const { sandbox, pdfPath, page, options = {} } = params
  const limits = options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }
  try {
    const res = await sandbox.exec(
      "pdftotext",
      ["-bbox", "-f", String(page), "-l", String(page), pdfPath, "-"],
      { limits },
    )
    return extractBboxPageLayout(res.stdout)
  } catch (err) {
    if (err instanceof SandboxError) return null
    throw err
  }
}

export async function extractPageWordBoxesSandboxed(params: {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly page: number
  readonly options?: { readonly timeoutMs?: number }
}): Promise<readonly PageWordBox[] | null> {
  return (await extractPageWordLayoutSandboxed(params))?.words ?? null
}
