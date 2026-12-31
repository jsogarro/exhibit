// Synthetic stage-2 fixture PDFs, generated at test time (Helvetica text runs and vector paths in PDF points).

export interface TextRun {
  readonly x: number
  readonly y: number
  readonly text: string
  readonly size?: number
}

export interface FixturePage {
  readonly texts: readonly TextRun[]
  readonly graphics?: string
  // A 2×2 grey image XObject named /Im1, for pages whose chart is a raster picture.
  readonly image?: boolean
}

const IMAGE_XOBJECT = "<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x80\x40\x20\x10\nendstream"

const esc = (s: string): string => s.replace(/[()\\]/g, (c) => `\\${c}`)

function pageStream(page: FixturePage): string {
  const text = page.texts.map((t) => `BT /F1 ${String(t.size ?? 9)} Tf ${String(t.x)} ${String(t.y)} Td (${esc(t.text)}) Tj ET`).join("\n")
  return `${page.graphics ?? ""}\n${text}`
}

export function buildPdf(pages: readonly FixturePage[]): Uint8Array {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
  const kids: string[] = []
  for (const page of pages) {
    const stream = pageStream(page)
    objects.push(`<< /Length ${String(Buffer.byteLength(stream, "latin1"))} >>\nstream\n${stream}\nendstream`)
    const contentRef = objects.length
    let xobject = ""
    if (page.image) {
      objects.push(IMAGE_XOBJECT)
      xobject = ` /XObject << /Im1 ${String(objects.length)} 0 R >>`
    }
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${xobject} >> /Contents ${String(contentRef)} 0 R >>`)
    kids.push(`${String(objects.length)} 0 R`)
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${String(pages.length)} >>`
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "latin1")]
  const offsets: number[] = []
  let cursor = chunks[0].byteLength
  objects.forEach((obj, i) => {
    offsets.push(cursor)
    const buf = Buffer.from(`${String(i + 1)} 0 obj\n${obj}\nendobj\n`, "latin1")
    chunks.push(buf)
    cursor += buf.byteLength
  })
  const xref = ["xref", `0 ${String(objects.length + 1)}`, "0000000000 65535 f ", ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n `)]
  chunks.push(Buffer.from([...xref, "trailer", `<< /Size ${String(objects.length + 1)} /Root 1 0 R >>`, "startxref", String(cursor), "%%EOF\n"].join("\n"), "latin1"))
  return new Uint8Array(Buffer.concat(chunks))
}

const COLS = [72, 200, 260, 320, 380] as const

// Two header rows: "2023" and "2024" each span two quarter columns; caption gives the unit.
export const SPANNING_TABLE_ROWS: readonly (readonly string[])[] = [
  ["North", "10.1", "11.2", "12.3", "13.4"],
  ["South", "(2.5)", "3.0", "4.1", "5.2"],
  ["West", "0.0", "-1.5", "2.0", "n.m."],
  ["Total", "7.6", "12.7", "18.4", "18.6"],
]

export function spanningTablePage(rows: readonly (readonly string[])[] = SPANNING_TABLE_ROWS): FixturePage {
  const texts: TextRun[] = [
    { x: 72, y: 720, text: "Table 1. Revenue by region", size: 11 },
    { x: 72, y: 704, text: "In millions of dollars" },
    { x: COLS[1], y: 680, text: "2023" },
    { x: COLS[3], y: 680, text: "2024" },
    { x: COLS[0], y: 664, text: "Region" },
    { x: COLS[1], y: 664, text: "Q1" }, { x: COLS[2], y: 664, text: "Q2" },
    { x: COLS[3], y: 664, text: "Q1" }, { x: COLS[4], y: 664, text: "Q2" },
  ]
  for (const [i, row] of rows.entries()) {
    for (const [c, text] of row.entries()) texts.push({ x: COLS[c], y: 646 - i * 16, text })
  }
  texts.push({ x: 72, y: 560, text: "Unrelated body text 17.5 about something else." })
  return { texts }
}

export const spanningHeaderTablePdf = (rows?: readonly (readonly string[])[]): Uint8Array => buildPdf([spanningTablePage(rows)])

const TWO_PAGE_HEADER = ["Country", "2022", "2023"] as const
export const TWO_PAGE_FIRST_ROWS = 16
export const TWO_PAGE_SECOND_ROWS = 3

const twoPageHeader = (y: number): TextRun[] => TWO_PAGE_HEADER.map((text, c) => ({ x: COLS[c], y, text }))
const twoPageRow = (n: number, y: number): TextRun[] => [
  { x: COLS[0], y, text: `Country${String(n)}` },
  { x: COLS[1], y, text: `${String(n)}.5` },
  { x: COLS[2], y, text: `${String(n + 1)}.25` },
]

export function twoPageTablePdf(): Uint8Array {
  const first: TextRun[] = [{ x: 72, y: 740, text: "Table 2. Output by country", size: 11 }, ...twoPageHeader(716)]
  for (let i = 0; i < TWO_PAGE_FIRST_ROWS; i += 1) first.push(...twoPageRow(i + 1, 696 - i * 40))
  const second: TextRun[] = [...twoPageHeader(740)]
  for (let i = 0; i < TWO_PAGE_SECOND_ROWS; i += 1) second.push(...twoPageRow(TWO_PAGE_FIRST_ROWS + i + 1, 720 - i * 20))
  second.push({ x: 72, y: 600, text: "Source: synthetic fixture." })
  return buildPdf([{ texts: first }, { texts: second }])
}

// A line chart with two series drawn as vector paths. Plot area: x 100..500 pt, y 200..500 pt;
// y axis 0..30 (ticks every 10), x categories 2020..2023 at evenly spaced positions.
export const VECTOR_CHART = {
  title: "Chart 1. Output growth",
  xLabels: ["2020", "2021", "2022", "2023"],
  series: [
    { name: "Alpha", rgb: [0.1, 0.3, 0.8], values: [5, 12.5, 20, 27.5] },
    { name: "Beta", rgb: [0.85, 0.2, 0.1], values: [25, 15, 10, 7.5] },
  ],
  yTicks: [0, 10, 20, 30],
} as const

const X0 = 100
const X1 = 500
const Y0 = 200
const Y1 = 500
const xAt = (i: number): number => X0 + 50 + i * 100
const yAt = (v: number): number => Y0 + (v / 30) * (Y1 - Y0)

export function vectorChartPage(options: { readonly tickLabels?: boolean; readonly names?: readonly string[] } = {}): FixturePage {
  const tickLabels = options.tickLabels ?? true
  const g: string[] = ["0 0 0 RG 1 w", `${String(X0)} ${String(Y0)} m ${String(X1)} ${String(Y0)} l S`, `${String(X0)} ${String(Y0)} m ${String(X0)} ${String(Y1)} l S`]
  for (const t of VECTOR_CHART.yTicks) g.push(`${String(X0 - 4)} ${String(yAt(t))} m ${String(X0)} ${String(yAt(t))} l S`)
  for (const s of VECTOR_CHART.series) {
    const pts = s.values.map((v, i) => `${String(xAt(i))} ${String(yAt(v))}`)
    g.push(`${s.rgb.join(" ")} RG 2 w ${pts[0]} m ${pts.slice(1).map((p) => `${p} l`).join(" ")} S`)
  }
  const texts: TextRun[] = [{ x: 100, y: 560, text: VECTOR_CHART.title, size: 11 }]
  if (tickLabels) {
    for (const t of VECTOR_CHART.yTicks) texts.push({ x: X0 - 20, y: yAt(t) - 3, text: String(t), size: 8 })
    VECTOR_CHART.xLabels.forEach((label, i) => { texts.push({ x: xAt(i) - 9, y: Y0 - 14, text: label, size: 8 }) })
  }
  VECTOR_CHART.series.forEach((s, i) => {
    g.push(`${s.rgb.join(" ")} RG 2 w ${String(140 + i * 120)} 530 m ${String(160 + i * 120)} 530 l S`)
    texts.push({ x: 165 + i * 120, y: 527, text: options.names?.[i] ?? s.name, size: 8 })
  })
  return { texts, graphics: g.join("\n") }
}

// A one-series bar chart on the same plot area and axes as VECTOR_CHART.
export const VECTOR_BAR_CHART = { title: "Chart 3. Orders", name: "Gamma", rgb: [0.2, 0.6, 0.3], values: [8, 16, 24, 12] } as const

export function vectorBarChartPdf(): Uint8Array {
  const g: string[] = ["0 0 0 RG 1 w", `${String(X0)} ${String(Y0)} m ${String(X1)} ${String(Y0)} l S`, `${String(X0)} ${String(Y0)} m ${String(X0)} ${String(Y1)} l S`]
  for (const t of VECTOR_CHART.yTicks) g.push(`${String(X0 - 4)} ${String(yAt(t))} m ${String(X0)} ${String(yAt(t))} l S`)
  const fill = `${VECTOR_BAR_CHART.rgb.join(" ")} rg`
  VECTOR_BAR_CHART.values.forEach((v, i) => { g.push(`${fill} ${String(xAt(i) - 15)} ${String(Y0)} 30 ${String(yAt(v) - Y0)} re f`) })
  g.push(`${fill} 140 526 10 8 re f`)
  const texts: TextRun[] = [{ x: 100, y: 560, text: VECTOR_BAR_CHART.title, size: 11 }, { x: 155, y: 527, text: VECTOR_BAR_CHART.name, size: 8 }]
  for (const t of VECTOR_CHART.yTicks) texts.push({ x: X0 - 20, y: yAt(t) - 3, text: String(t), size: 8 })
  VECTOR_CHART.xLabels.forEach((label, i) => { texts.push({ x: xAt(i) - 9, y: Y0 - 14, text: label, size: 8 }) })
  return buildPdf([{ texts, graphics: g.join("\n") }])
}

export const vectorChartPdf = (options: { readonly tickLabels?: boolean } = {}): Uint8Array => buildPdf([vectorChartPage(options)])

// A chart drawn as a picture: no vector paths for Path V, so the model method reads it.
export function rasterChartPage(title = "Chart 2. Raster picture"): FixturePage {
  return { texts: [{ x: 100, y: 620, text: title, size: 11 }], graphics: "q 400 0 0 300 100 300 cm /Im1 Do Q", image: true }
}

export const rasterChartPdf = (title?: string): Uint8Array => buildPdf([rasterChartPage(title)])

// Normalized item boxes (x, y from the top-left) stage 1 would report for these fixtures.
export const RASTER_CHART_BBOX = { x: 0.15, y: 0.22, w: 0.69, h: 0.41 }
export const SPANNING_TABLE_BBOX = { x: 0.1, y: 0.07, w: 0.6, h: 0.19 }
export const TWO_PAGE_BBOXES = [{ x: 0.1, y: 0.05, w: 0.6, h: 0.93 }, { x: 0.1, y: 0.05, w: 0.6, h: 0.12 }] as const
export const VECTOR_CHART_BBOX = { x: 0.1, y: 0.27, w: 0.75, h: 0.5 }
