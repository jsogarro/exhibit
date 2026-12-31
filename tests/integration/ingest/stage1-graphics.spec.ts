import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { requirePoppler } from "../../helpers/require-poppler"
import {
  createSimpleStage1Transport,
  drainWorkerJobs,
  makeStage1OkOutcome,
  uploadPdfViaHttp,
} from "./helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

interface SyntheticPageSpec {
  readonly contentStream: string
  readonly withImageXObject?: boolean
}

function buildSyntheticPdf(pages: readonly SyntheticPageSpec[]): Uint8Array {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  const rawRgb = Buffer.from([
    20, 90, 160, 20, 90, 160, 200, 60, 40, 200, 60, 40,
    20, 90, 160, 20, 90, 160, 200, 60, 40, 200, 60, 40,
    40, 150, 80, 40, 150, 80, 240, 180, 30, 240, 180, 30,
    40, 150, 80, 40, 150, 80, 240, 180, 30, 240, 180, 30,
  ]).toString("latin1")
  const imageObjNum = objects.length + 1
  objects.push(
    `<< /Type /XObject /Subtype /Image /Width 4 /Height 4 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${String(rawRgb.length)} >>\nstream\n${rawRgb}\nendstream`,
  )

  const kids: string[] = []
  for (const page of pages) {
    const contentObjNum = objects.length + 1
    objects.push(
      `<< /Length ${String(page.contentStream.length)} >>\nstream\n${page.contentStream}\nendstream`,
    )
    const resources = page.withImageXObject
      ? `<< /Font << /F1 3 0 R >> /XObject << /Im1 ${String(imageObjNum)} 0 R >> >>`
      : "<< /Font << /F1 3 0 R >> >>"
    const pageObjNum = objects.length + 1
    kids.push(`${String(pageObjNum)} 0 R`)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${String(contentObjNum)} 0 R >>`,
    )
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${String(pages.length)} >>`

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
  chunks.push(
    Buffer.from(
      [
        ...xrefLines,
        "trailer",
        `<< /Size ${String(objects.length + 1)} /Root 1 0 R >>`,
        "startxref",
        String(xrefOffset),
        "%%EOF\n",
      ].join("\n"),
      "latin1",
    ),
  )
  return new Uint8Array(Buffer.concat(chunks))
}

async function runSinglePdfExtract(params: {
  readonly prefix: string
  readonly filename: string
  readonly pdfBytes: Uint8Array
  readonly items: readonly Record<string, unknown>[]
}): Promise<{
  readonly liveItems: readonly { readonly kind: string; readonly title: string }[]
  readonly itemsDropped: number
}> {
  const dir = mkdtempSync(path.join(os.tmpdir(), params.prefix))
  dirs.push(dir)
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  await prepareDataRoot(dir, { clock })

  const transport = createSimpleStage1Transport(() => makeStage1OkOutcome(params.items))
  const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
    clock,
    role: "worker",
    gatewayTransport: transport,
  })
  try {
    const up = await uploadPdfViaHttp({
      container,
      filename: params.filename,
      bytes: params.pdfBytes,
      idempotencyKey: `${params.prefix}-upload-1`,
    })
    expect(up.status).toBe(202)
    await drainWorkerJobs(container)

    const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
    try {
      const liveItems = db
        .prepare("select kind, title from item_version where status = 'live' order by ordinal asc")
        .all() as { kind: string; title: string }[]
      const pageRow = db
        .prepare("select items_dropped from page where page_no = 1")
        .get() as { items_dropped: number } | undefined
      return { liveItems, itemsDropped: pageRow?.items_dropped ?? 0 }
    } finally {
      db.close()
    }
  } finally {
    await container.close()
  }
}

describe("ingest/stage1-graphics", () => {
  it("drops stage-1 chart detections on a text-only Figure Notes page even with a top header rule", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const figureNotesPdf = buildSyntheticPdf([
      {
        // Top header rule at PDF y=744 (normalized y ≈ 0.06) + text-only Figure Notes entries below
        contentStream: [
          "1 w 66 744 m 522 744 l S",
          "BT /F1 11 Tf 72 752 Td (Figure Notes) Tj ET",
          "BT /F1 10 Tf 72 640 Td (Figure A. Market depth) Tj ET",
          "BT /F1 9 Tf 72 624 Td (Market depth is computed as the average of posted quote sizes.) Tj ET",
          "BT /F1 10 Tf 72 520 Td (Figure B. Bid-ask spreads) Tj ET",
          "BT /F1 9 Tf 72 504 Td (Bid-ask spreads are expressed as a multiple of tick size.) Tj ET",
        ].join("\n"),
      },
    ])

    const res = await runSinglePdfExtract({
      prefix: "exhibit-fig-notes-",
      filename: "figure-notes.pdf",
      pdfBytes: figureNotesPdf,
      items: [
        {
          kind: "chart",
          title: "Figure A. Market depth",
          title_printed: true,
          summary: "Market depth is computed as the average of posted quote sizes.",
          box_2d: [180, 110, 260, 860],
        },
        {
          kind: "chart",
          title: "Figure B. Bid-ask spreads",
          title_printed: true,
          summary: "Bid-ask spreads are expressed as a multiple of tick size.",
          box_2d: [330, 110, 410, 860],
        },
      ],
    })

    expect(res.liveItems).toEqual([])
    expect(res.itemsDropped).toBe(2)
  })

  it("keeps a real vector chart with a caption while dropping a text-only chart hallucination on the same page", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const mixedPdf = buildSyntheticPdf([
      {
        // Drawn axes and bars in upper half (PDF y=460..640 -> normalized y ≈ 0.19..0.42), text-only note below
        contentStream: [
          "BT /F1 11 Tf 72 660 Td (Figure 1.1. Quarterly GDP Growth) Tj ET",
          "1 w 90 460 m 90 630 l 500 460 l S",
          "0.2 0.4 0.7 rg 130 460 45 95 re f 220 460 45 135 re f 310 460 45 110 re f",
          "0 0 0 rg BT /F1 9 Tf 72 440 Td (Source: Synthetic Quarterly Accounts.) Tj ET",
          "BT /F1 10 Tf 72 220 Td (Figure B. Notes on historical revisions) Tj ET",
          "BT /F1 9 Tf 72 204 Td (Historical series are revised annually without plotted graphics.) Tj ET",
        ].join("\n"),
      },
    ])

    const res = await runSinglePdfExtract({
      prefix: "exhibit-vec-chart-",
      filename: "vector-chart-and-note.pdf",
      pdfBytes: mixedPdf,
      items: [
        {
          kind: "chart",
          title: "Figure 1.1. Quarterly GDP Growth",
          title_printed: true,
          caption: "Source: Synthetic Quarterly Accounts.",
          summary: "Quarterly real GDP growth rose across the three bars.",
          box_2d: [170, 120, 450, 840],
        },
        {
          kind: "chart",
          title: "Figure B. Notes on historical revisions",
          title_printed: true,
          summary: "Historical series are revised annually.",
          box_2d: [700, 110, 790, 860],
        },
      ],
    })

    expect(res.liveItems).toEqual([{ kind: "chart", title: "Figure 1.1. Quarterly GDP Growth" }])
    expect(res.itemsDropped).toBe(1)
  })

  it("keeps a real raster-image chart with a caption and keeps a text-only data table", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const rasterAndTablePdf = buildSyntheticPdf([
      {
        withImageXObject: true,
        // Embedded raster chart in upper half (PDF y=460..640 -> normalized y ≈ 0.19..0.42), pure text table below
        contentStream: [
          "BT /F1 11 Tf 72 660 Td (Figure 2.1. Credit Spreads) Tj ET",
          "q 360 0 0 180 100 460 cm /Im1 Do Q",
          "BT /F1 9 Tf 72 440 Td (Source: Synthetic Bond Index.) Tj ET",
          "BT /F1 11 Tf 72 300 Td (Table 1. Regional Revenue Summary) Tj ET",
          "BT /F1 9 Tf 72 280 Td (Region        2024        2025) Tj ET",
          "BT /F1 9 Tf 72 264 Td (North         120.4       135.8) Tj ET",
        ].join("\n"),
      },
    ])

    const res = await runSinglePdfExtract({
      prefix: "exhibit-raster-table-",
      filename: "raster-chart-and-table.pdf",
      pdfBytes: rasterAndTablePdf,
      items: [
        {
          kind: "chart",
          title: "Figure 2.1. Credit Spreads",
          title_printed: true,
          caption: "Source: Synthetic Bond Index.",
          summary: "Embedded raster chart of credit spreads.",
          box_2d: [170, 130, 450, 800],
        },
        {
          kind: "table",
          title: "Table 1. Regional Revenue Summary",
          title_printed: true,
          summary: "Text-only table of regional revenue for 2024 and 2025.",
          column_headers: ["Region", "2024", "2025"],
          box_2d: [600, 100, 720, 820],
        },
      ],
    })

    expect(res.liveItems).toEqual([
      { kind: "chart", title: "Figure 2.1. Credit Spreads" },
      { kind: "table", title: "Table 1. Regional Revenue Summary" },
    ])
    expect(res.itemsDropped).toBe(0)
  })
})
