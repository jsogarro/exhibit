import type { CanonicalBox, CanonicalItem } from "../../domain/canonical/page.schema"
import { canonicalChartToRedraw, type RedrawNullReason } from "../../domain/charts/helpers"
import type { ChartShape, PlotlyFigure } from "../../domain/charts/inputs"
import type { Id } from "../../domain/ids"
import type { Principal } from "../local/principal"
import type { ItemDataService, ProvenanceBadge } from "./data"

export interface ItemPlotlyPayload {
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly cropUrl: string
  readonly pageUrl: string
  readonly bbox: CanonicalBox
  readonly provenanceBadge: ProvenanceBadge
  readonly approximate: true
  readonly shape: ChartShape | null
  readonly redraw: PlotlyFigure | null
  readonly redrawReason: RedrawNullReason | null
}

export interface ItemPlotlyService {
  getItemPlotly(
    principal: Principal,
    itemId: Id<"itm">,
    options?: { readonly versionId?: Id<"itv"> },
  ): Promise<ItemPlotlyPayload | null>
}

export function createItemPlotlyService(deps: { readonly itemData: ItemDataService }): ItemPlotlyService {
  return {
    async getItemPlotly(principal, itemId, options) {
      const loaded = await deps.itemData.getCanonicalItem(principal, itemId, options)
      if (!loaded) return null
      const { payload, canonical } = loaded

      const syntheticCanonical: CanonicalItem = canonical ?? {
        itemId: payload.itemId,
        itemVersionId: payload.itemVersionId,
        pageNo: payload.pageNo,
        ordinal: 0,
        kind: payload.kind,
        bbox: payload.bbox,
        title: payload.title,
        titlePrinted: true,
        summary: "",
        searchText: "",
        cropIsPageFallback: false,
        extractionMethod: payload.chart?.extractionMethod ?? "vlm",
        extractionStatus: payload.extractionStatus,
        confidence: payload.confidence,
        provenanceBadge: payload.provenanceBadge,
        injectionSuspect: false,
        footnotes: [],
        warnings: [],
        ...(payload.chart ? { chart: payload.chart } : {}),
        ...(payload.table ? { table: payload.table } : {}),
      }

      const redrawRes = canonicalChartToRedraw(syntheticCanonical, { cropUrl: payload.cropUrl })
      return {
        itemId: payload.itemId,
        itemVersionId: payload.itemVersionId,
        cropUrl: payload.cropUrl,
        pageUrl: payload.pageUrl,
        bbox: payload.bbox,
        provenanceBadge: payload.provenanceBadge,
        approximate: true,
        shape: redrawRes.shape,
        redraw: redrawRes.redraw,
        redrawReason: redrawRes.redrawReason,
      }
    },
  }
}
