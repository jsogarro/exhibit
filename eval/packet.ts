import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import type { PdfProcessor } from "../core/application/ports/pdf"
import { type GoldChart, parseGoldChart } from "./charts/gold"
import type { ChartHarnessOptions } from "./charts/harness"
import type { GoldTable } from "./tables/metrics"
import type { TableExtractionInput } from "./tables/methods"

export interface PacketDeps {
  readonly goldDir: string
  readonly pdfsDir: string
  readonly pdf: Pick<PdfProcessor, "extractText" | "extractPageWordBoxes">
}

interface ManifestRow {
  readonly id: string
  readonly doc: string
  readonly page: number
  readonly ordinal: number
}

function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex")
}

function pdfsBySha(pdfsDir: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const f of readdirSync(pdfsDir).filter((n) => n.toLowerCase().endsWith(".pdf"))) {
    map.set(sha256File(path.join(pdfsDir, f)), f)
  }
  return map
}

// The manifest titles hold quotes only inside the title column, which comes after every column read here.
function readManifest(file: string): ManifestRow[] {
  return readFileSync(file, "utf8").split(/\r?\n/).slice(1).filter((l) => l.trim() !== "").map((line) => {
    const [id, , doc, page, ordinal] = line.split(",")
    return { id, doc, page: Number(page), ordinal: Number(ordinal) }
  })
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8")) as unknown
}

function toDataUrl(file: string): string {
  return `data:image/jpeg;base64,${readFileSync(file).toString("base64")}`
}

function requireManifestId(rows: readonly ManifestRow[], want: Omit<ManifestRow, "id">): string {
  const row = rows.find((r) => r.doc === want.doc && r.page === want.page && r.ordinal === want.ordinal)
  if (!row) {
    throw new Error(`No manifest row for ${want.doc} page ${String(want.page)} ordinal ${String(want.ordinal)}`)
  }
  return row.id
}

export async function loadChartPacket(deps: PacketDeps): Promise<{
  readonly gold: GoldChart[]
  readonly inputFor: NonNullable<ChartHarnessOptions["inputFor"]>
}> {
  const gold = (readJson(path.join(deps.goldDir, "gold-charts.json")) as unknown[]).map(parseGoldChart)
  const bySha = pdfsBySha(deps.pdfsDir)
  const manifest = readManifest(path.join(deps.goldDir, "charts", "manifest.csv"))
  const textByDoc = new Map<string, readonly string[]>()
  const inputs = new Map<string, { cropDescription: string; textLayer: string; imageDataUrl: string }>()
  for (const chart of gold) {
    const doc = bySha.get(chart.ref.docSha256)
    if (!doc) {
      throw new Error(`Gold chart document ${chart.ref.docSha256.slice(0, 12)} has no PDF in --pdfs`)
    }
    if (!textByDoc.has(doc)) {
      textByDoc.set(doc, await deps.pdf.extractText(path.join(deps.pdfsDir, doc)))
    }
    const id = requireManifestId(manifest, { doc, page: chart.ref.page, ordinal: chart.ref.regionOrdinal })
    inputs.set(`${chart.ref.docSha256}:${String(chart.ref.page)}:${String(chart.ref.regionOrdinal)}`, {
      cropDescription: `Chart title fingerprint: ${chart.ref.titleFingerprint}`,
      textLayer: textByDoc.get(doc)?.[chart.ref.page - 1] ?? "",
      imageDataUrl: toDataUrl(path.join(deps.goldDir, "charts", id, "crop.jpg")),
    })
  }
  return {
    gold,
    inputFor: (g) => {
      const hit = inputs.get(`${g.ref.docSha256}:${String(g.ref.page)}:${String(g.ref.regionOrdinal)}`)
      if (!hit) {
        throw new Error("Chart input not preloaded")
      }
      return hit
    },
  }
}

export async function loadTablePacket(deps: PacketDeps): Promise<{
  readonly gold: GoldTable[]
  readonly inputs: TableExtractionInput[]
}> {
  const gold = readJson(path.join(deps.goldDir, "gold-tables.json")) as GoldTable[]
  const byPrefix = new Map([...pdfsBySha(deps.pdfsDir)].map(([sha, doc]) => [sha.slice(0, 12), doc]))
  const manifest = readManifest(path.join(deps.goldDir, "tables", "manifest.csv"))
  const inputs: TableExtractionInput[] = []
  for (const table of gold) {
    const [prefix, pageText, ordinalText] = table.tableId.split(":")
    const doc = byPrefix.get(prefix)
    if (!doc) {
      throw new Error(`Gold table ${table.tableId} has no PDF in --pdfs`)
    }
    const page = Number(pageText)
    const id = requireManifestId(manifest, { doc, page, ordinal: Number(ordinalText) })
    const imagePath = path.join(deps.goldDir, "tables", id, "crop.jpg")
    const words = (await deps.pdf.extractPageWordBoxes?.(path.join(deps.pdfsDir, doc), page)) ?? []
    inputs.push({
      tableId: table.tableId,
      cropDescription: `Table ${table.tableId}`,
      imagePath,
      imageDataUrl: toDataUrl(imagePath),
      popplerWordGrid: words.map((w) => `${w.x.toFixed(3)},${w.y.toFixed(3)} ${w.text}`).join("\n"),
    })
  }
  return { gold, inputs }
}
