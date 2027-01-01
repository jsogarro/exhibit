import sharp from "sharp"

export interface PdfPageSpec {
  readonly lines: readonly { readonly y: number; readonly text: string }[]
}

function buildXref(offsets: readonly number[], objCount: number, startXref: number): Buffer {
  const lines = [
    "xref",
    `0 ${String(objCount + 1)}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${String(objCount + 1)} /Root 1 0 R >>`,
    "startxref",
    String(startXref),
    "%%EOF\n",
  ]
  return Buffer.from(lines.join("\n"), "latin1")
}

export function buildSyntheticMultiPagePdf(pages: readonly PdfPageSpec[]): Uint8Array<ArrayBuffer> {
  const streams = pages.map((page) =>
    page.lines.map((l) => `BT /F1 12 Tf 72 ${String(l.y)} Td (${l.text.replace(/[()\\]/g, " ")}) Tj ET`).join("\n"),
  )
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  const pageObjNums: number[] = []
  for (const stream of streams) {
    const contentNum = objects.length + 1
    objects.push(`<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`)
    const pageNum = objects.length + 1
    pageObjNums.push(pageNum)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(contentNum)} 0 R >>`,
    )
  }
  objects[1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${String(n)} 0 R`).join(" ")}] /Count ${String(pageObjNums.length)} >>`
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "latin1")]
  const offsets: number[] = [0]
  let cursor = chunks[0].byteLength
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor)
    const buf = Buffer.from(`${String(i + 1)} 0 obj\n${objects[i]}\nendobj\n`, "latin1")
    chunks.push(buf)
    cursor += buf.byteLength
  }
  chunks.push(buildXref(offsets, objects.length, cursor))
  const combined = Buffer.concat(chunks)
  const out = new Uint8Array(combined.byteLength)
  out.set(combined)
  return out
}

export async function makeSyntheticPng(
  rgb: readonly [number, number, number],
  size: readonly [number, number],
): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({
      create: { width: size[0], height: size[1], channels: 4, background: { r: rgb[0], g: rgb[1], b: rgb[2], alpha: 1 } },
    })
      .png()
      .toBuffer(),
  )
}
