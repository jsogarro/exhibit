export interface ByteRange {
  readonly start: number
  readonly end: number
}

export interface StreamedAssetResult {
  readonly status: 200 | 206
  readonly body: Uint8Array | ReadableStream<Uint8Array>
  readonly headers: Readonly<Record<string, string>>
}

export const PDF_MIME = "application/pdf"
export const PNG_MIME = "image/png"
export const VALID_ID_RE = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/

export function snapAssetWidth(requested: number, allowedWidths: readonly number[]): number {
  const sorted = [...allowedWidths].toSorted((a, b) => a - b)
  if (sorted.length === 0) return Math.max(1, Math.round(requested))
  for (const w of sorted) {
    if (w >= requested) return w
  }
  return sorted[sorted.length - 1]
}

export function sanitizeDispositionFilename(raw: string | null | undefined, fallback = "asset"): string {
  let out = ""
  for (const ch of raw ?? "") {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || code >= 0x7f || ch === '"' || ch === "\\" || ch === "/") {
      out += " "
    } else {
      out += ch
    }
  }
  const cleaned = out.replace(/\s+/g, " ").trim()
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback
}

export function parseByteRangeHeader(rangeHeader: string | null | undefined, totalBytes: number): ByteRange | null {
  if (!rangeHeader || totalBytes <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === "" && rawEnd === "") return null
  if (rawStart === "") {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    return { start: Math.max(0, totalBytes - suffix), end: totalBytes - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd === "" ? totalBytes - 1 : Math.min(totalBytes - 1, Number(rawEnd))
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= totalBytes) {
    return null
  }
  return { start, end }
}

export async function readStreamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

export function extensionForMime(mime: string): string {
  if (mime === PDF_MIME) return "pdf"
  if (mime === PNG_MIME) return "png"
  return "jpg"
}

function optionalHeader(key: string, val: number | null | undefined): Record<string, string> {
  return val === undefined || val === null ? {} : { [key]: String(val) }
}

export function buildAssetHeaders(params: {
  readonly mime: string
  readonly sha256: string
  readonly filename: string
  readonly download?: boolean
  readonly width?: number | null
  readonly height?: number | null
  readonly dpi?: number | null
  readonly totalBytes?: number
  readonly range?: ByteRange | null
}): Record<string, string> {
  const dispType = params.download ? "attachment" : "inline"
  const headers: Record<string, string> = {
    "Content-Type": params.mime,
    "Cache-Control": "private, max-age=31536000, immutable",
    ETag: `"${params.sha256}"`,
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `${dispType}; filename="${sanitizeDispositionFilename(params.filename)}"`,
    ...optionalHeader("X-Asset-Width", params.width),
    ...optionalHeader("X-Asset-Height", params.height),
    ...optionalHeader("X-Asset-Dpi", params.dpi),
  }
  if (params.mime === PDF_MIME) headers["Accept-Ranges"] = "bytes"
  if (params.range && params.totalBytes !== undefined) {
    headers["Content-Range"] = `bytes ${String(params.range.start)}-${String(params.range.end)}/${String(params.totalBytes)}`
    headers["Content-Length"] = String(params.range.end - params.range.start + 1)
  } else if (params.totalBytes !== undefined) {
    headers["Content-Length"] = String(params.totalBytes)
  }
  return headers
}
