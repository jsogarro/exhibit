import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import sharp from "sharp"

export const PAGE_W_PT = 612
export const PAGE_H_PT = 792
export const PAGE_W_PX = 1020
export const PAGE_H_PX = 1320

export interface NormalizedBbox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export const CHART_BBOX: NormalizedBbox = {
  x: 48 / PAGE_W_PT,
  y: 87.6 / PAGE_H_PT,
  w: 516 / PAGE_W_PT,
  h: 290.4 / PAGE_H_PT,
}

export const TABLE_BBOX: NormalizedBbox = {
  x: 48 / PAGE_W_PT,
  y: 444 / PAGE_H_PT,
  w: 516 / PAGE_W_PT,
  h: 258 / PAGE_H_PT,
}

const CHART_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="860" height="484" viewBox="0 0 860 484">
  <rect width="860" height="484" fill="#fcfbf7"/>
  <rect x="2" y="2" width="856" height="480" fill="none" stroke="#d8d4c8" stroke-width="2"/>
  <text x="40" y="46" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" fill="#1d1d1b">Figure 1: Headline CPI Inflation (2021-2024)</text>
  <text x="40" y="74" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" fill="#57534e">Annual percent change, synthetic benchmark series</text>
  <line x1="96" y1="396" x2="812" y2="396" stroke="#78716c" stroke-width="2"/>
  <line x1="96" y1="324" x2="812" y2="324" stroke="#e7e5e4" stroke-width="1"/>
  <line x1="96" y1="252" x2="812" y2="252" stroke="#e7e5e4" stroke-width="1"/>
  <line x1="96" y1="180" x2="812" y2="180" stroke="#e7e5e4" stroke-width="1"/>
  <line x1="96" y1="108" x2="812" y2="108" stroke="#e7e5e4" stroke-width="1"/>
  <text x="80" y="401" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">0%</text>
  <text x="80" y="329" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">2%</text>
  <text x="80" y="257" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">4%</text>
  <text x="80" y="185" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">6%</text>
  <text x="80" y="113" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">8%</text>
  <rect x="150" y="227" width="104" height="169" rx="4" fill="#475569"/>
  <text x="202" y="213" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#1d1d1b">4.7%</text>
  <text x="202" y="424" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" fill="#292524">2021</text>
  <rect x="314" y="162" width="104" height="234" rx="4" fill="#0f766e"/>
  <text x="366" y="148" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#1d1d1b">6.5%</text>
  <text x="366" y="424" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" fill="#292524">2022</text>
  <rect x="478" y="248" width="104" height="148" rx="4" fill="#1d4ed8"/>
  <text x="530" y="234" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#1d1d1b">4.1%</text>
  <text x="530" y="424" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" fill="#292524">2023</text>
  <rect x="642" y="292" width="104" height="104" rx="4" fill="#b45309"/>
  <text x="694" y="278" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#1d1d1b">2.9%</text>
  <text x="694" y="424" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" fill="#292524">2024</text>
  <text x="40" y="462" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">Source: Macro Inflation Review 2024, p. 2 (synthetic fixture)</text>
</svg>`

const TABLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="860" height="430" viewBox="0 0 860 430">
  <rect width="860" height="430" fill="#fcfbf7"/>
  <rect x="2" y="2" width="856" height="426" fill="none" stroke="#d8d4c8" stroke-width="2"/>
  <text x="40" y="50" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="700" fill="#1d1d1b">Table 1: Annual CPI Rates (%)</text>
  <text x="40" y="78" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" fill="#57534e">Selected indicators, 2023 vs 2024</text>
  <rect x="40" y="106" width="780" height="52" fill="#1e293b"/>
  <text x="62" y="139" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">Series</text>
  <text x="530" y="139" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">2023</text>
  <text x="790" y="139" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="700" fill="#ffffff">2024</text>
  <rect x="40" y="158" width="780" height="58" fill="#ffffff"/>
  <text x="62" y="194" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" fill="#1d1d1b">Headline CPI</text>
  <text x="530" y="194" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" font-weight="700" fill="#1d4ed8">4.1%</text>
  <text x="790" y="194" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" font-weight="700" fill="#b45309">2.9%</text>
  <rect x="40" y="216" width="780" height="58" fill="#f5f5f4"/>
  <text x="62" y="252" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" fill="#1d1d1b">Core CPI</text>
  <text x="530" y="252" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" fill="#78716c">-</text>
  <text x="790" y="252" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" font-weight="700" fill="#0f766e">3.2%</text>
  <rect x="40" y="274" width="780" height="58" fill="#ffffff"/>
  <text x="62" y="310" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" fill="#1d1d1b">Services CPI</text>
  <text x="530" y="310" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" fill="#1d1d1b">5.0%</text>
  <text x="790" y="310" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="17" fill="#1d1d1b">3.6%</text>
  <line x1="40" y1="332" x2="820" y2="332" stroke="#cbd5e1" stroke-width="2"/>
  <text x="40" y="392" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" fill="#57534e">Source: Macro Inflation Review 2024, p. 2 (synthetic fixture)</text>
</svg>`

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function escapePdfText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)")
}

function buildScannedPage3Svg(quote: string): string {
  const safeQuote = escapeXml(quote)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1020" height="1320" viewBox="0 0 1020 1320">
  <rect width="1020" height="1320" fill="#fcfbf8"/>
  <rect x="48" y="48" width="924" height="1224" fill="none" stroke="#e2ddd3" stroke-width="2"/>
  <text x="84" y="126" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="700" fill="#1d1d1b">Macro Inflation Review 2024</text>
  <text x="84" y="162" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" fill="#57534e">Appendix Page 3 - Scanned Archive Excerpt (Raster Only)</text>
  <line x1="84" y1="188" x2="936" y2="188" stroke="#cbd5e1" stroke-width="2"/>
  <rect x="84" y="246" width="852" height="184" rx="6" fill="#f5f3ed" stroke="#d6d1c6" stroke-width="2"/>
  <text x="116" y="302" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" font-weight="700" fill="#0f766e">QUARTERLY LOGISTICS NOTE</text>
  <text x="116" y="352" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#1d1d1b">${safeQuote}</text>
  <text x="116" y="394" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" fill="#57534e">Image-only appendix page without embedded PDF text layer.</text>
</svg>`
}

const ASCII = "ascii" as const

function makeImageObject(params: { readonly width: number; readonly height: number; readonly jpeg: Buffer }): Buffer {
  const head = Buffer.from(
    `<< /Type /XObject /Subtype /Image /Width ${String(params.width)} /Height ${String(params.height)} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${String(params.jpeg.length)} >>\nstream\n`,
    ASCII,
  )
  return Buffer.concat([head, params.jpeg, Buffer.from("\nendstream", ASCII)])
}

function makeStreamObject(content: string): Buffer {
  const body = Buffer.from(content, ASCII)
  const head = Buffer.from(`<< /Length ${String(body.length)} >>\nstream\n`, ASCII)
  return Buffer.concat([head, body, Buffer.from("\nendstream", ASCII)])
}

function assembleBinaryPdf(objects: readonly Buffer[]): Uint8Array<ArrayBuffer> {
  const chunks: Buffer[] = [Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xff, 0xff, 0xff, 0xff, 0x0a])]
  let offset = chunks[0]?.length ?? 0
  const offsets: number[] = [0]

  for (const [idx, obj] of objects.entries()) {
    offsets.push(offset)
    const prefix = Buffer.from(`${String(idx + 1)} 0 obj\n`, ASCII)
    const suffix = Buffer.from("\nendobj\n", ASCII)
    chunks.push(prefix, obj, suffix)
    offset += prefix.length + obj.length + suffix.length
  }

  const xrefOffset = offset
  const xrefLines = [
    `xref\n0 ${String(objects.length + 1)}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((pos) => `${String(pos).padStart(10, "0")} 00000 n `),
    `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>`,
    `startxref\n${String(xrefOffset)}\n%%EOF\n`,
  ]
  chunks.push(Buffer.from(xrefLines.join("\n"), ASCII))
  const merged = Buffer.concat(chunks)
  const out = new Uint8Array(new ArrayBuffer(merged.length))
  out.set(merged)
  return out
}

export async function buildBrowserPdfA(params: {
  readonly page1Lines: readonly { readonly y: number; readonly text: string }[]
  readonly page3Quote: string
}): Promise<Uint8Array<ArrayBuffer>> {
  const [chartJpeg, tableJpeg, scanJpeg] = await Promise.all([
    sharp(Buffer.from(CHART_SVG)).jpeg({ quality: 92 }).toBuffer(),
    sharp(Buffer.from(TABLE_SVG)).jpeg({ quality: 92 }).toBuffer(),
    sharp(Buffer.from(buildScannedPage3Svg(params.page3Quote))).jpeg({ quality: 92 }).toBuffer(),
  ])

  const page1Stream = params.page1Lines
    .map((line) => `BT /F1 12 Tf 48 ${String(line.y)} Td (${escapePdfText(line.text)}) Tj ET`)
    .join("\n")
  const page2Stream = [
    "BT /F1 13 Tf 48 748 Td (Macro Inflation Review 2024 - Page 2: Exhibits) Tj ET",
    "q 516 0 0 290.4 48 414 cm /ImChart Do Q",
    "q 516 0 0 258 48 90 cm /ImTable Do Q",
  ].join("\n")
  const page3Stream = "q 612 0 0 792 0 0 cm /ImScan Do Q"

  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", ASCII),
    Buffer.from("<< /Type /Pages /Kids [4 0 R 6 0 R 10 0 R] /Count 3 >>", ASCII),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", ASCII),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>", ASCII),
    makeStreamObject(page1Stream),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /ImChart 8 0 R /ImTable 9 0 R >> >> /Contents 7 0 R >>", ASCII),
    makeStreamObject(page2Stream),
    makeImageObject({ width: 860, height: 484, jpeg: chartJpeg }),
    makeImageObject({ width: 860, height: 430, jpeg: tableJpeg }),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /ImScan 12 0 R >> >> /Contents 11 0 R >>", ASCII),
    makeStreamObject(page3Stream),
    makeImageObject({ width: PAGE_W_PX, height: PAGE_H_PX, jpeg: scanJpeg }),
  ]
  return assembleBinaryPdf(objects)
}

export function renderPdfPagePng(pdfBytes: Uint8Array, pageNo: number): Uint8Array<ArrayBuffer> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-pdf-render-"))
  try {
    const pdfPath = path.join(dir, "doc.pdf")
    const outPrefix = path.join(dir, "page")
    writeFileSync(pdfPath, pdfBytes)
    execFileSync("pdftoppm", ["-png", "-r", "120", "-f", String(pageNo), "-l", String(pageNo), pdfPath, outPrefix], {
      stdio: "ignore",
    })
    const pngName = readdirSync(dir).find((name) => name.startsWith("page-") && name.endsWith(".png"))
    if (!pngName) throw new Error(`pdftoppm did not emit a PNG for page ${String(pageNo)}`)
    const buf = readFileSync(path.join(dir, pngName))
    const out = new Uint8Array(new ArrayBuffer(buf.length))
    out.set(buf)
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function extractCropFromPagePng(
  pagePng: Uint8Array,
  bbox: NormalizedBbox,
): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await sharp(pagePng)
    .extract({
      left: Math.round(bbox.x * PAGE_W_PX),
      top: Math.round(bbox.y * PAGE_H_PX),
      width: Math.round(bbox.w * PAGE_W_PX),
      height: Math.round(bbox.h * PAGE_H_PX),
    })
    .png()
    .toBuffer()
  const out = new Uint8Array(new ArrayBuffer(buf.length))
  out.set(buf)
  return out
}
