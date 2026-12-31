import { createHash } from "node:crypto"
import { crc32 } from "node:zlib"

import sharp from "sharp"

import { buildCitationFilename } from "../../domain/export/citation"
import { embedPngTextChunks } from "../../domain/export/png-text"
import type { Id } from "../../domain/ids"
import type { AssetsService } from "../assets"
import {
  buildAssetHeaders,
  PNG_MIME,
  readStreamToBuffer,
  type StreamedAssetResult,
} from "../assets/helpers"
import type { Principal } from "../local/principal"
import type { ItemCitationService } from "./citation"

export interface ItemCropService {
  getDownloadableCrop(
    principal: Principal,
    itemId: Id<"itm">,
    options?: { readonly width?: number; readonly versionId?: Id<"itv"> },
  ): Promise<StreamedAssetResult | null>
}

async function toPngBuffer(body: Uint8Array | ReadableStream<Uint8Array>, mime: string): Promise<Uint8Array> {
  const raw = body instanceof Uint8Array ? Buffer.from(body) : await readStreamToBuffer(body)
  if (mime === PNG_MIME) return new Uint8Array(raw)
  const converted = await sharp(raw).png().toBuffer()
  return new Uint8Array(converted)
}

export function createItemCropService(deps: {
  readonly assets: AssetsService
  readonly citations: ItemCitationService
}): ItemCropService {
  return {
    async getDownloadableCrop(principal, itemId, options) {
      const [crop, citation] = await Promise.all([
        deps.assets.getItemCrop(principal, itemId, {
          width: options?.width,
          download: false,
          versionId: options?.versionId,
        }),
        deps.citations.getItemCitation(principal, itemId, { versionId: options?.versionId }),
      ])
      if (!crop || !citation) return null

      const mime = crop.headers["Content-Type"] ?? PNG_MIME
      const withCitation = await toPngBuffer(crop.body, mime).then((basePng) => embedPngTextChunks(
        basePng,
        [
          { keyword: "Citation", text: citation.text },
          { keyword: "Title", text: citation.fields.itemTitle },
          { keyword: "Source", text: citation.fields.documentTitle },
          { keyword: "ItemVersion", text: citation.fields.itemVersionId },
        ],
        (bytes) => crc32(bytes),
      )).catch(() => null)
      if (!withCitation) return null

      const sha256 = createHash("sha256").update(withCitation).digest("hex")
      const filename = buildCitationFilename(citation.fields, "png")
      return {
        status: 200,
        body: withCitation,
        headers: buildAssetHeaders({
          mime: PNG_MIME,
          sha256,
          filename,
          download: true,
          totalBytes: withCitation.byteLength,
        }),
      }
    },
  }
}

export function wrapAssetsWithCitationCrop(
  baseAssets: AssetsService,
  cropService: ItemCropService,
): AssetsService {
  return {
    ...baseAssets,
    getItemCrop(principal, itemId, options) {
      if (options?.download === true) {
        return cropService.getDownloadableCrop(principal, itemId as Id<"itm">, {
          width: options.width,
          versionId: options.versionId as Id<"itv"> | undefined,
        })
      }
      return baseAssets.getItemCrop(principal, itemId, options)
    },
  }
}
