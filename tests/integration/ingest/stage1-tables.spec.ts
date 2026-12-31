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

function buildSyntheticTextPdf(contentStream: string): Uint8Array {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [5 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${String(contentStream.length)} >>\nstream\n${contentStream}\nendstream`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 4 0 R >>",
  ]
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
  const xrefLines = ["xref", `0 ${String(objects.length + 1)}`, "0000000000 65535 f "]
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

interface LiveItemRow {
  readonly kind: string
  readonly title: string
  readonly bbox_x: number
  readonly bbox_y: number
  readonly bbox_w: number
  readonly bbox_h: number
  readonly search_text: string
}

async function runSinglePageExtract(params: {
  readonly prefix: string
  readonly filename: string
  readonly pdfBytes: Uint8Array
  readonly items: readonly Record<string, unknown>[]
}): Promise<{ readonly liveItems: readonly LiveItemRow[]; readonly itemsDropped: number }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), params.prefix))
  dirs.push(dir)
  const clock = { now: () => new Date("2026-12-26T15:00:00.000Z") }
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
        .prepare(
          "select kind, title, bbox_x, bbox_y, bbox_w, bbox_h, search_text from item_version where status = 'live' order by ordinal asc",
        )
        .all() as LiveItemRow[]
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

describe("ingest/stage1-tables", () => {
  it("w09k: drops prose and TOC detections misclassified as tables during ingest while keeping a real data table", async (ctx) => {
    if (!requirePoppler(ctx)) return
    // MediaBox [0 0 612 792]; PDF y is bottom-up, normalized y = (792 - pdfY) / 792.
    const pdfBytes = buildSyntheticTextPdf(
      [
        // Upper band (norm y ~ 0.10..0.24): narrative prose with inline percentages/currency
        "BT /F1 10 Tf 40 700 Td (The composition of our latest class was 29% women and 24% Asian professionals.) Tj ET",
        "BT /F1 10 Tf 40 682 Td (Noninterest expense was $34.8 billion, up 12%, reflecting technology spend.) Tj ET",
        "BT /F1 10 Tf 40 664 Td (Total modified residential mortgage loans reached $154 million in 2023.) Tj ET",
        // Middle band (norm y ~ 0.34..0.48): TOC section list with monotonic page numbers on far right
        "BT /F1 10 Tf 40 500 Td (LIQUIDITY RISK) Tj ET",
        "BT /F1 10 Tf 520 500 Td (94) Tj ET",
        "BT /F1 10 Tf 40 482 Td (High-Quality Liquid Assets) Tj ET",
        "BT /F1 10 Tf 520 482 Td (95) Tj ET",
        "BT /F1 10 Tf 40 464 Td (Deposits and Funding) Tj ET",
        "BT /F1 10 Tf 520 464 Td (96) Tj ET",
        // Lower band (norm y ~ 0.60..0.76): real multi-column numeric data table
        "BT /F1 11 Tf 40 300 Td (Table 1. Regional Revenue Summary) Tj ET",
        "BT /F1 10 Tf 40 280 Td (Region) Tj ET",
        "BT /F1 10 Tf 300 280 Td (2023) Tj ET",
        "BT /F1 10 Tf 420 280 Td (2022) Tj ET",
        "BT /F1 10 Tf 40 262 Td (Americas) Tj ET",
        "BT /F1 10 Tf 300 262 Td ($1,240) Tj ET",
        "BT /F1 10 Tf 420 262 Td ($1,110) Tj ET",
        "BT /F1 10 Tf 40 244 Td (EMEA) Tj ET",
        "BT /F1 10 Tf 300 244 Td ($890) Tj ET",
        "BT /F1 10 Tf 420 244 Td ($820) Tj ET",
      ].join("\n"),
    )

    const res = await runSinglePageExtract({
      prefix: "exhibit-w09k-prose-",
      filename: "prose-toc-and-table.pdf",
      pdfBytes,
      items: [
        {
          kind: "table",
          title: "The composition of our latest class was 29% women",
          title_printed: false,
          column_headers: ["Group", "Share"],
          key_figures: ["29%", "$34.8 billion"],
          summary: "Prose paragraph misclassified as a table.",
          box_2d: [90, 50, 210, 920],
        },
        {
          kind: "table",
          title: "LIQUIDITY RISK",
          title_printed: true,
          summary: "Section index listing page numbers.",
          box_2d: [340, 50, 460, 920],
        },
        {
          kind: "table",
          title: "Table 1. Regional Revenue Summary",
          title_printed: true,
          column_headers: ["Region", "2023", "2022"],
          key_figures: ["$1,240", "$890"],
          summary: "Regional revenue increased across Americas and EMEA.",
          box_2d: [590, 50, 740, 920],
        },
      ],
    })

    expect(res.liveItems.map((item) => ({ kind: item.kind, title: item.title }))).toEqual([
      { kind: "table", title: "Table 1. Regional Revenue Summary" },
    ])
    expect(res.itemsDropped).toBe(2)
  })

  it("w09k: merges vertically contiguous row-group split tables into one union item while keeping separately titled stacked tables distinct", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfBytes = buildSyntheticTextPdf(
      [
        // Upper table split into 2 vertically contiguous row-group boxes (norm y ~ 0.10..0.34)
        "BT /F1 10 Tf 40 700 Td ($ in millions) Tj ET",
        "BT /F1 10 Tf 200 700 Td (2023) Tj ET",
        "BT /F1 10 Tf 260 700 Td (2022) Tj ET",
        "BT /F1 10 Tf 40 682 Td (Corporate equities) Tj ET",
        "BT /F1 10 Tf 40 664 Td (Beginning balance) Tj ET",
        "BT /F1 10 Tf 200 664 Td (116) Tj ET",
        "BT /F1 10 Tf 260 664 Td (115) Tj ET",
        "BT /F1 10 Tf 40 646 Td (Ending balance) Tj ET",
        "BT /F1 10 Tf 200 646 Td (199) Tj ET",
        "BT /F1 10 Tf 260 646 Td (116) Tj ET",
        "BT /F1 10 Tf 40 618 Td (Investments) Tj ET",
        "BT /F1 10 Tf 40 600 Td (Beginning balance) Tj ET",
        "BT /F1 10 Tf 200 600 Td (923) Tj ET",
        "BT /F1 10 Tf 260 600 Td (1,125) Tj ET",
        "BT /F1 10 Tf 40 582 Td (Ending balance) Tj ET",
        "BT /F1 10 Tf 200 582 Td (949) Tj ET",
        "BT /F1 10 Tf 260 582 Td (923) Tj ET",
        // Lower separate table with its own explicit title (norm y ~ 0.56..0.72)
        "BT /F1 11 Tf 40 340 Td (Table 2. Capital Ratios) Tj ET",
        "BT /F1 10 Tf 40 320 Td (CET1 ratio) Tj ET",
        "BT /F1 10 Tf 200 320 Td (14.4%) Tj ET",
        "BT /F1 10 Tf 260 320 Td (14.1%) Tj ET",
        "BT /F1 10 Tf 40 302 Td (Tier 1 ratio) Tj ET",
        "BT /F1 10 Tf 200 302 Td (15.8%) Tj ET",
        "BT /F1 10 Tf 260 302 Td (15.2%) Tj ET",
      ].join("\n"),
    )

    const res = await runSinglePageExtract({
      prefix: "exhibit-w09k-split-",
      filename: "split-and-stacked-tables.pdf",
      pdfBytes,
      items: [
        {
          kind: "table",
          title: "Corporate equities",
          title_printed: false,
          column_headers: ["2023", "2022"],
          key_figures: ["199"],
          summary: "Level 3 rollforward for corporate equities.",
          box_2d: [100, 50, 210, 520],
        },
        {
          kind: "table",
          title: "Investments",
          title_printed: false,
          column_headers: ["2023", "2022"],
          key_figures: ["949"],
          summary: "Level 3 rollforward for investments.",
          box_2d: [215, 50, 295, 520],
        },
        {
          kind: "table",
          title: "Table 2. Capital Ratios",
          title_printed: true,
          column_headers: ["2023", "2022"],
          key_figures: ["14.4%"],
          summary: "Regulatory capital ratios for 2023 and 2022.",
          box_2d: [550, 50, 660, 520],
        },
      ],
    })

    expect(res.liveItems.map((item) => item.title)).toEqual([
      "Corporate equities",
      "Table 2. Capital Ratios",
    ])
    expect(res.liveItems[0].bbox_y).toBeCloseTo(0.1, 3)
    expect(res.liveItems[0].bbox_h).toBeCloseTo(0.195, 3)
    expect(res.liveItems[0].search_text).toContain("Investments")
    expect(res.itemsDropped).toBe(1)
  })
})
