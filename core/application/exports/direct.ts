import { buildCitationFilename } from "../../domain/export/citation"
import { exportChartToDelimited, exportTableToDelimited } from "../../domain/export/csv"
import type { Id } from "../../domain/ids"
import { sanitizeDispositionFilename, type StreamedAssetResult } from "../assets/helpers"
import type { ItemCitationService } from "../items/citation"
import type { ItemCropService } from "../items/crop"
import type { ItemDataService } from "../items/data"
import type { Principal } from "../local/principal"

export type DirectExportFormat = "csv" | "tsv" | "png"
export type DirectExportView = "crop"

export interface DirectExportService {
  renderItemExport(
    principal: Principal,
    itemId: Id<"itm">,
    options: {
      readonly format: DirectExportFormat
      readonly view?: DirectExportView
      readonly versionId?: Id<"itv">
    },
  ): Promise<StreamedAssetResult | null>
}

export function createDirectExportService(deps: {
  readonly itemData: ItemDataService
  readonly citations: ItemCitationService
  readonly crops: ItemCropService
}): DirectExportService {
  return {
    async renderItemExport(principal, itemId, options) {
      if (options.format === "png") {
        return deps.crops.getDownloadableCrop(principal, itemId, { versionId: options.versionId })
      }

      const [data, citation] = await Promise.all([
        deps.itemData.getItemData(principal, itemId, { versionId: options.versionId }),
        deps.citations.getItemCitation(principal, itemId, { versionId: options.versionId }),
      ])
      if (!data || !citation) return null

      let text: string
      if (data.kind === "table" && data.table) {
        text = exportTableToDelimited(data.table, citation, options.format)
      } else if (data.kind === "chart" && data.chart) {
        text = exportChartToDelimited(data.chart, citation, options.format)
      } else {
        const delim = options.format === "tsv" ? "\t" : ","
        text = `Source${delim}${citation.text}\n`
      }

      const bytes = new TextEncoder().encode(text)
      const mime =
        options.format === "tsv"
          ? "text/tab-separated-values; charset=utf-8"
          : "text/csv; charset=utf-8"
      const filename = sanitizeDispositionFilename(
        buildCitationFilename(citation.fields, options.format),
      )

      return {
        status: 200,
        body: bytes,
        headers: {
          "Content-Type": mime,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": String(bytes.byteLength),
        },
      }
    },
  }
}
