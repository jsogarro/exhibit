import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { PdfProcessor } from "../../../core/application/ports/pdf"
import { loadChartPacket, loadTablePacket } from "../../../eval/packet"
import { makeGold } from "./fixtures"

const PDF_BYTES = Buffer.from("%PDF-1.4 synthetic")
const SHA = createHash("sha256").update(PDF_BYTES).digest("hex")

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "w10l-packet-"))
  const pdfs = path.join(root, "pdfs")
  const gold = path.join(root, "gold")
  mkdirSync(pdfs)
  mkdirSync(path.join(gold, "charts/c001"), { recursive: true })
  mkdirSync(path.join(gold, "tables/t001"), { recursive: true })
  writeFileSync(path.join(pdfs, "doc-a.pdf"), PDF_BYTES)
  writeFileSync(path.join(gold, "charts/c001/crop.jpg"), "jpgbytes")
  writeFileSync(path.join(gold, "tables/t001/crop.jpg"), "tablejpg")
  writeFileSync(path.join(gold, "charts/manifest.csv"), "id,reserve,doc,page,ordinal,split,title,legacyId\nc001,False,doc-a.pdf,3,0,dev,A title,1\n")
  writeFileSync(path.join(gold, "tables/manifest.csv"), "id,reserve,doc,page,ordinal,split,title,legacyId\nt001,False,doc-a.pdf,5,0,dev,T title,2\n")
  writeFileSync(path.join(gold, "gold-charts.json"), JSON.stringify([makeGold(SHA)]))
  writeFileSync(path.join(gold, "gold-tables.json"), JSON.stringify([{ tableId: `${SHA.slice(0, 12)}:5:0`, cells: [] }]))
  const pdf = {
    extractText: () => Promise.resolve(["p1", "p2", "text of page three"]),
    extractPageWordBoxes: () => Promise.resolve([{ x: 0.1, y: 0.2, w: 0.1, h: 0.01, text: "Banks" }, { x: 0.5, y: 0.2, w: 0.1, h: 0.01, text: "2.9" }]),
  } as unknown as PdfProcessor
  return { gold, pdfs, pdf }
}

describe("O6 packet loader", () => {
  it("AC-97@M1: charts get their crop as a data url and their page text layer", async () => {
    const { gold, pdfs, pdf } = setup()
    const packet = await loadChartPacket({ goldDir: gold, pdfsDir: pdfs, pdf })
    expect(packet.gold).toHaveLength(1)
    const input = packet.inputFor(packet.gold[0])
    expect(input.imageDataUrl).toBe(`data:image/jpeg;base64,${Buffer.from("jpgbytes").toString("base64")}`)
    expect(input.textLayer).toBe("text of page three")
  })

  it("AC-97@M1: tables get a crop path, a data url and a poppler word grid", async () => {
    const { gold, pdfs, pdf } = setup()
    const packet = await loadTablePacket({ goldDir: gold, pdfsDir: pdfs, pdf })
    expect(packet.inputs).toHaveLength(1)
    expect(packet.inputs[0].imagePath).toBe(path.join(gold, "tables/t001/crop.jpg"))
    expect(packet.inputs[0].imageDataUrl).toContain("data:image/jpeg;base64,")
    expect(packet.inputs[0].popplerWordGrid).toBe("0.100,0.200 Banks\n0.500,0.200 2.9")
  })

  it("AC-97@M1: a gold chart whose document is not in --pdfs is a loud error", async () => {
    const { gold, pdfs, pdf } = setup()
    writeFileSync(path.join(gold, "gold-charts.json"), JSON.stringify([makeGold("f".repeat(64))]))
    await expect(loadChartPacket({ goldDir: gold, pdfsDir: pdfs, pdf })).rejects.toThrow(/no PDF/)
  })
})
