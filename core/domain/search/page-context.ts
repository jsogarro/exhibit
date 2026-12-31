export const PAGE_CONTEXT_MAX_CHARS = 4_000
const PAGE_CONTEXT_Y_MARGIN = 0.08
const PAGE_CONTEXT_X_MARGIN = 0.04
const PAGE_CONTEXT_EDGE_SNAP = 0.15

export interface PageContextBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface ExtractPageContextOptions {
  readonly maxChars?: number
  readonly yMargin?: number
  readonly xMargin?: number
  readonly edgeSnap?: number
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function isValidBox(box: PageContextBox | null): box is PageContextBox {
  return (
    box !== null &&
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.w) &&
    Number.isFinite(box.h) &&
    box.w > 0 &&
    box.h > 0
  )
}

function isWhitespaceControl(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d
}

function isStrippedChar(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x7f ||
    code === 0xad ||
    (code >= 0x200b && code <= 0x200d) ||
    code === 0x2060 ||
    code === 0xfeff
  )
}

function normalizeContextText(value: string): string {
  let out = ""
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (isWhitespaceControl(code)) {
      out += " "
    } else if (!isStrippedChar(code)) {
      out += value[i]
    }
  }
  return out.replace(/\s+/g, " ").trim()
}

function boundToWord(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) return ""
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars)
  if (/\s/.test(text[maxChars])) return cut.trimEnd()
  const lastSpace = cut.lastIndexOf(" ")
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()
}

function sliceLineCols(line: string, startCol: number, endCol: number): string {
  if (startCol <= 0 && endCol >= line.length) return line
  let s = Math.min(line.length, Math.max(0, startCol))
  let e = Math.min(line.length, Math.max(s, endCol))
  while (s > 0 && s < line.length && !/\s/.test(line[s]) && !/\s/.test(line[s - 1])) s -= 1
  while (e > s && e < line.length && !/\s/.test(line[e]) && !/\s/.test(line[e - 1])) e += 1
  return line.slice(s, e)
}

function sliceLayoutWindow(params: {
  readonly lines: readonly string[]
  readonly maxWidth: number
  readonly box: PageContextBox
  readonly yMargin: number
  readonly xMargin: number
  readonly edgeSnap: number
  readonly maxChars: number
}): string {
  const { lines, maxWidth, box, yMargin, xMargin, edgeSnap, maxChars } = params
  const y0 = clamp01(box.y - yMargin)
  const y1 = clamp01(box.y + box.h + yMargin)
  const x0 = box.x <= edgeSnap ? 0 : clamp01(box.x - xMargin)
  const x1 = box.x + box.w >= 1 - edgeSnap ? 1 : clamp01(box.x + box.w + xMargin)

  const startLine = Math.floor(y0 * lines.length)
  const endLine = Math.min(lines.length, Math.ceil(y1 * lines.length))
  const startCol = x0 === 0 ? 0 : Math.floor(x0 * maxWidth)
  const endCol = x1 === 1 ? maxWidth : Math.ceil(x1 * maxWidth)

  const parts: string[] = []
  for (let i = startLine; i < endLine; i += 1) {
    const piece = sliceLineCols(lines[i], startCol, endCol).trim()
    if (piece.length > 0) parts.push(piece)
  }
  return boundToWord(normalizeContextText(parts.join(" ")), maxChars)
}

export function extractItemPageContext(
  pageText: string,
  bbox: PageContextBox | null,
  options: ExtractPageContextOptions = {},
): string {
  const maxChars = options.maxChars ?? PAGE_CONTEXT_MAX_CHARS
  if (pageText.trim().length === 0) return ""
  if (!isValidBox(bbox)) return boundToWord(normalizeContextText(pageText), maxChars)

  const lines = pageText.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) lines.pop()
  if (lines.length === 0) return ""

  const maxWidth = Math.max(...lines.map((line) => line.length), 1)
  const yMargin = options.yMargin ?? PAGE_CONTEXT_Y_MARGIN
  const xMargin = options.xMargin ?? PAGE_CONTEXT_X_MARGIN
  const edgeSnap = options.edgeSnap ?? PAGE_CONTEXT_EDGE_SNAP

  const primary = sliceLayoutWindow({ lines, maxWidth, box: bbox, yMargin, xMargin, edgeSnap, maxChars })
  if (primary.length > 0) return primary
  return sliceLayoutWindow({ lines, maxWidth, box: bbox, yMargin: yMargin * 2, xMargin, edgeSnap, maxChars })
}
