import { deflateSync } from "node:zlib"

/**
 * Generates minimal valid PDFs at test time (never committed as .pdf files).
 */
function buildPdfFromObjects(objects: readonly string[], trailerExtra = ""): Uint8Array {
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "latin1")]
  const offsets: number[] = [0]
  let cursor = chunks[0].byteLength

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor)
    const objBuf = Buffer.from(`${String(i + 1)} 0 obj\n${objects[i]}\nendobj\n`, "latin1")
    chunks.push(objBuf)
    cursor += objBuf.byteLength
  }

  const xrefOffset = cursor
  const xrefLines = [`xref`, `0 ${String(objects.length + 1)}`, `0000000000 65535 f `]
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `)
  }
  const trailer = [
    ...xrefLines,
    `trailer`,
    `<< /Size ${String(objects.length + 1)} /Root 1 0 R ${trailerExtra}>>`,
    `startxref`,
    String(xrefOffset),
    `%%EOF\n`,
  ].join("\n")
  chunks.push(Buffer.from(trailer, "latin1"))
  return new Uint8Array(Buffer.concat(chunks))
}

export function generateValidPdf(options: {
  readonly pages?: number
  readonly widthPt?: number
  readonly heightPt?: number
  readonly text?: string
} = {}): Uint8Array {
  const pages = options.pages ?? 1
  const widthPt = options.widthPt ?? 612
  const heightPt = options.heightPt ?? 792
  const text = options.text ?? "Sample Exhibit Revenue 4.2%"
  const safeText = text.replace(/[()\\]/g, " ")
  const streamBody = `BT /F1 12 Tf 72 720 Td (${safeText}) Tj ET`

  const objects: string[] = [
    `<< /Type /Catalog /Pages 2 0 R >>`,
    "", // placeholder for Pages object (index 1 -> obj 2)
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`, // obj 3
    `<< /Length ${String(streamBody.length)} >>\nstream\n${streamBody}\nendstream`, // obj 4
  ]

  const kids: string[] = []
  for (let i = 0; i < pages; i += 1) {
    const objNum = objects.length + 1
    kids.push(`${String(objNum)} 0 R`)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(widthPt)} ${String(heightPt)}] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>`,
    )
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${String(pages)} >>`
  return buildPdfFromObjects(objects)
}

export function generateZeroPagePdf(): Uint8Array {
  return buildPdfFromObjects([
    `<< /Type /Catalog /Pages 2 0 R >>`,
    `<< /Type /Pages /Kids [] /Count 0 >>`,
  ])
}

export function generateEncryptedPdf(): Uint8Array {
  // Standard Security Handler /Encrypt dictionary (V=1, R=2) causes pdfinfo to report Encrypted: yes
  const encryptObj = `<< /Filter /Standard /V 1 /R 2 /O <0000000000000000000000000000000000000000000000000000000000000000> /U <0000000000000000000000000000000000000000000000000000000000000000> /P -4 >>`
  return buildPdfFromObjects(
    [
      `<< /Type /Catalog /Pages 2 0 R >>`,
      `<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>`,
      encryptObj,
    ],
    `/Encrypt 4 0 R /ID [<0123456789abcdef> <0123456789abcdef>] `,
  )
}

export function generateOversizedPagePdf(widthPt = 4000, heightPt = 4000): Uint8Array {
  return generateValidPdf({ pages: 1, widthPt, heightPt, text: "Huge page" })
}

export function generateManyPagesPdf(pages = 5000): Uint8Array {
  return generateValidPdf({ pages, widthPt: 612, heightPt: 792, text: "Bulk page" })
}

/**
 * Small valid PDF containing a heavily compressed FlateDecode stream and a huge
 * declared page dimension (200,000 pt) to exercise decompression-bomb and pixel-cap rejection.
 */
export function generateDecompressionBombPdf(): Uint8Array {
  const zeros = Buffer.alloc(4 * 1024 * 1024, 0x20)
  const compressed = deflateSync(zeros, { level: 9 })
  const header = Buffer.from("%PDF-1.4\n", "latin1")
  const obj1 = Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "latin1")
  const obj2 = Buffer.from("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n", "latin1")
  const obj3 = Buffer.from(
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200000 200000] /Contents 4 0 R >>\nendobj\n",
    "latin1",
  )
  const obj4Start = Buffer.from(
    `4 0 obj\n<< /Filter /FlateDecode /Length ${String(compressed.byteLength)} >>\nstream\n`,
    "latin1",
  )
  const obj4End = Buffer.from("\nendstream\nendobj\n", "latin1")
  const parts = [header, obj1, obj2, obj3, obj4Start, compressed, obj4End]
  const offsets: number[] = [0]
  let pos = header.byteLength
  offsets.push(pos)
  pos += obj1.byteLength
  offsets.push(pos)
  pos += obj2.byteLength
  offsets.push(pos)
  pos += obj3.byteLength
  offsets.push(pos)
  pos += obj4Start.byteLength + compressed.byteLength + obj4End.byteLength

  const xref = [
    "xref",
    "0 5",
    "0000000000 65535 f ",
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n `),
    "trailer",
    "<< /Size 5 /Root 1 0 R >>",
    "startxref",
    String(pos),
    "%%EOF\n",
  ].join("\n")
  parts.push(Buffer.from(xref, "latin1"))
  return new Uint8Array(Buffer.concat(parts))
}

export function generateUnreadablePdf(): Uint8Array {
  return new Uint8Array(Buffer.from("%PDF-1.4\n%corrupt-body-without-xref-or-trailer\n0 0 obj\n<<", "latin1"))
}

export function generateNonPdfBytes(): Uint8Array {
  return new Uint8Array(Buffer.from("<html><body>Not a PDF file</body></html>\n", "utf8"))
}
