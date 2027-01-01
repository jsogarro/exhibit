import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import sharp from "sharp"
import { describe, expect, it } from "vitest"

import { readStreamToBuffer } from "../../../core/application/assets/helpers"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { prepareRealWorkerChatFixture, type RealWorkerChatFixture } from "../../ui/fixtures/chat/c6-real-root"
import { renderPdfPagePng } from "../../ui/fixtures/chat/c6-render"

interface AssetRow {
  readonly page_no: number
  readonly sha256: string
  readonly width: number
  readonly height: number
  readonly size_bytes: number
  readonly mime: string
}

interface ItemRow {
  readonly id: string
  readonly kind: string
  readonly page_no: number
  readonly bbox_x: number
  readonly bbox_y: number
  readonly bbox_w: number
  readonly bbox_h: number
  readonly crop_sha256: string
  readonly size_bytes: number
  readonly mime: string
}

type BlobReader = (sha256: string, sizeBytes: number, mime: string) => Promise<Uint8Array>

async function nonWhiteRatio(pngBytes: Uint8Array): Promise<number> {
  const { data, info } = await sharp(pngBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const total = info.width * info.height
  let ink = 0
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] ?? 255
    const g = data[i + 1] ?? 255
    const b = data[i + 2] ?? 255
    if (r < 245 || g < 245 || b < 245) ink += 1
  }
  return ink / total
}

function extractPage3WordCount(pdfBytes: Uint8Array): number {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-p3-words-"))
  try {
    const pdfPath = path.join(dir, "doc.pdf")
    writeFileSync(pdfPath, pdfBytes)
    const xml = execFileSync("pdftotext", ["-bbox-layout", "-f", "3", "-l", "3", pdfPath, "-"], { encoding: "utf8" })
    return (xml.match(/<word\b/g) ?? []).length
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function assertCropDerivedFromPage(params: {
  readonly page2Png: Uint8Array
  readonly pageDims: { readonly width: number; readonly height: number }
  readonly item: ItemRow
  readonly cropBytes: Uint8Array
}): Promise<void> {
  const { page2Png, pageDims, item, cropBytes } = params
  const region = {
    left: Math.round(item.bbox_x * pageDims.width),
    top: Math.round(item.bbox_y * pageDims.height),
    width: Math.round(item.bbox_w * pageDims.width),
    height: Math.round(item.bbox_h * pageDims.height),
  }
  const extracted = new Uint8Array(await sharp(page2Png).extract(region).png().toBuffer())
  expect(await nonWhiteRatio(extracted)).toBeGreaterThan(0.08)

  const [extMeta, cropMeta] = await Promise.all([sharp(extracted).metadata(), sharp(cropBytes).metadata()])
  expect(cropMeta.width).toBe(extMeta.width)
  expect(cropMeta.height).toBe(extMeta.height)
  expect(Buffer.compare(Buffer.from(cropBytes), Buffer.from(extracted))).toBe(0)
}

async function verifyPageAssetsAndCrops(params: {
  readonly db: BetterSqlite3.Database
  readonly workspaceId: string
  readonly fixture: RealWorkerChatFixture
  readonly readBlob: BlobReader
}): Promise<void> {
  const { db, workspaceId, fixture, readBlob } = params
  const doc = db
    .prepare(
      `select dv.id as dv_id, dv.pdf_sha256, b.size_bytes, b.mime
       from document d
       join document_version dv on dv.workspace_id = d.workspace_id and dv.id = d.published_version_id
       join blob b on b.workspace_id = dv.workspace_id and b.sha256 = dv.pdf_sha256
       where d.workspace_id = ? and d.id = ?`,
    )
    .get(workspaceId, fixture.docAId) as {
      readonly dv_id: string
      readonly pdf_sha256: string
      readonly size_bytes: number
      readonly mime: string
    }

  const pdfBytes = await readBlob(doc.pdf_sha256, doc.size_bytes, doc.mime)
  expect(extractPage3WordCount(pdfBytes)).toBe(0)

  const assets = db
    .prepare(
      `select a.page_no, a.sha256, a.width, a.height, b.size_bytes, b.mime
       from asset a
       join blob b on b.workspace_id = a.workspace_id and b.sha256 = a.sha256
       where a.workspace_id = ? and a.document_version_id = ? and a.kind = 'page'
       order by a.page_no asc`,
    )
    .all(workspaceId, doc.dv_id) as AssetRow[]
  expect(assets.map((a) => a.page_no)).toEqual([1, 2, 3])

  const renderedPages = [1, 2, 3].map((p) => renderPdfPagePng(pdfBytes, p))
  for (const [idx, asset] of assets.entries()) {
    const storedPng = await readBlob(asset.sha256, asset.size_bytes, asset.mime)
    const renderedPng = renderedPages[idx]
    if (!renderedPng) throw new Error(`Missing rendered page ${String(idx + 1)}`)
    expect(Buffer.compare(Buffer.from(storedPng), Buffer.from(renderedPng))).toBe(0)
  }

  const page2Png = renderedPages[1]
  const page3Png = renderedPages[2]
  if (!page2Png || !page3Png) throw new Error("Expected rendered pages 2 and 3")
  expect(await nonWhiteRatio(page3Png)).toBeGreaterThan(0.01)

  const page2Meta = await sharp(page2Png).metadata()
  const pageDims = { width: page2Meta.width ?? 0, height: page2Meta.height ?? 0 }
  expect(pageDims).toEqual({ width: 1020, height: 1320 })

  const items = db
    .prepare(
      `select iv.id, iv.kind, iv.page_no, iv.bbox_x, iv.bbox_y, iv.bbox_w, iv.bbox_h, iv.crop_sha256, b.size_bytes, b.mime
       from item_version iv
       join blob b on b.workspace_id = iv.workspace_id and b.sha256 = iv.crop_sha256
       where iv.workspace_id = ? and iv.id in (?, ?)
       order by iv.ordinal asc`,
    )
    .all(workspaceId, fixture.chartItvId, fixture.tableItvId) as ItemRow[]
  expect(items).toHaveLength(2)

  for (const item of items) {
    expect(item.page_no).toBe(2)
    const cropBytes = await readBlob(item.crop_sha256, item.size_bytes, item.mime)
    await assertCropDerivedFromPage({ page2Png, pageDims, item, cropBytes })
  }
}

describe("C6 browser fixture PDF, page image, and crop consistency", () => {
  it("embeds chart & table on PDF page 2, raster quote on page 3 with zero word boxes, stores page 1-3 assets, and derives crops from page 2 pixels", async () => {
    const fixture = await prepareRealWorkerChatFixture()
    const { config } = loadConfig({ CS_DATA_ROOT: fixture.templateRoot, CS_CONFIG_DIR: fixture.configDir })
    const container = compose(config, {
      role: "web",
      gatewayTransport: { send: () => Promise.reject(new Error("Consistency check must not call gateway")) },
    })
    const db = new BetterSqlite3(path.join(fixture.templateRoot, "catalog.db"), { readonly: true })
    try {
      const principal = await container.localPrincipal.getLocalPrincipal()
      const scope = {
        workspaceId: principal.workspaceId,
        actor: { kind: "user" as const, userId: principal.userId },
        requestId: "c6-consistency",
      }
      const readBlob: BlobReader = async (sha256, sizeBytes, mime) =>
        new Uint8Array(
          await readStreamToBuffer(
            await container.blobs.get(scope, { workspaceId: principal.workspaceId, sha256, sizeBytes, mime }),
          ),
        )
      await verifyPageAssetsAndCrops({ db, workspaceId: principal.workspaceId, fixture, readBlob })
    } finally {
      db.close()
      await container.close()
      fixture.cleanup()
    }
  })
})
