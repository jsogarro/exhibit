import { z } from "zod"

import {
  CanonicalChartSchema,
  CanonicalTableSchema,
  NormBoxSchema,
} from "../../core/domain/canonical/page.schema"
import { CHART_SHAPES } from "../../core/domain/charts/inputs"
import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"

const ItemParamsSchema = z.object({
  id: z.string().min(1),
})

const VersionQuerySchema = z.object({
  version: z.string().optional(),
})

const ProvenanceBadgeSchema = z.enum(["all_labelled", "mixed", "all_interpolated", "unresolved"])

const ItemDataResponseSchema = z.object({
  itemId: z.string(),
  itemVersionId: z.string(),
  documentId: z.string(),
  documentVersionId: z.string(),
  kind: z.enum(["chart", "table"]),
  title: z.string(),
  pageNo: z.number().int(),
  bbox: NormBoxSchema,
  cropUrl: z.string(),
  pageUrl: z.string(),
  provenanceBadge: ProvenanceBadgeSchema,
  extractionStatus: z.enum(["complete", "partial", "figures_only"]),
  confidence: z.enum(["high", "medium", "low"]).nullable(),
  sourceLine: z.string().nullable(),
  chart: CanonicalChartSchema.nullable(),
  table: CanonicalTableSchema.nullable(),
})

const PlotlyFigureSchema = z.object({
  data: z.array(z.record(z.string(), z.unknown())),
  layout: z.record(z.string(), z.unknown()),
})

const ItemPlotlyResponseSchema = z.object({
  itemId: z.string(),
  itemVersionId: z.string(),
  cropUrl: z.string(),
  pageUrl: z.string(),
  bbox: NormBoxSchema,
  provenanceBadge: ProvenanceBadgeSchema,
  approximate: z.literal(true),
  shape: z.enum(CHART_SHAPES).nullable(),
  redraw: PlotlyFigureSchema.nullable(),
  redrawReason: z.enum(["no_helper_for_shape", "invalid_tool_input", "no_chart_data"]).nullable(),
})

const ItemCitationResponseSchema = z.object({
  text: z.string(),
  fields: z.object({
    documentTitle: z.string(),
    publisher: z.string().nullable(),
    editionDate: z.string().nullable(),
    pageNo: z.number().int(),
    itemTitle: z.string(),
    itemId: z.string(),
    itemVersionId: z.string(),
    itemUrl: z.string(),
    sourceLine: z.string().nullable(),
  }),
})

const DirectExportQuerySchema = z.object({
  format: z.enum(["csv", "tsv", "png"]),
  view: z.enum(["crop"]).optional(),
  version: z.string().optional(),
})

const ITEM_NOT_FOUND_TITLE = "Item not found"

function toBinaryResponse(result: {
  readonly status: 200 | 206
  readonly body: Uint8Array | ReadableStream<Uint8Array>
  readonly headers: Readonly<Record<string, string>>
}): Response {
  const bodyInit: BodyInit =
    result.body instanceof Uint8Array ? Buffer.from(result.body) : result.body
  return new Response(bodyInit, {
    status: result.status,
    headers: new Headers(result.headers),
  })
}

export const getItemDataRoute = route({
  method: "GET",
  path: "/v1/items/{id}/data",
  operationId: "getItemData",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ItemParamsSchema,
  query: VersionQuerySchema,
  response: ItemDataResponseSchema,
  mcp: { name: "get_item_data", readOnly: true },
  handler: async ({ principal, params, query, services }) => {
    if (!services.itemData) {
      throw new ProblemError(500, "internal", "Item data service unavailable")
    }
    const data = await services.itemData.getItemData(principal, params.id as Id<"itm">, {
      versionId: query.version as Id<"itv"> | undefined,
    })
    if (!data) {
      throw new ProblemError(404, "not_found", {
        title: ITEM_NOT_FOUND_TITLE,
        detail: "The requested item data was not found",
      })
    }
    return { status: 200, body: ItemDataResponseSchema.parse(data) }
  },
})

export const getItemPlotlyRoute = route({
  method: "GET",
  path: "/v1/items/{id}/plotly",
  operationId: "getItemPlotly",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ItemParamsSchema,
  query: VersionQuerySchema,
  response: ItemPlotlyResponseSchema,
  handler: async ({ principal, params, query, services }) => {
    if (!services.itemPlotly) {
      throw new ProblemError(500, "internal", "Item plotly service unavailable")
    }
    const result = await services.itemPlotly.getItemPlotly(principal, params.id as Id<"itm">, {
      versionId: query.version as Id<"itv"> | undefined,
    })
    if (!result) {
      throw new ProblemError(404, "not_found", {
        title: ITEM_NOT_FOUND_TITLE,
        detail: "The requested item was not found",
      })
    }
    return { status: 200, body: ItemPlotlyResponseSchema.parse(result) }
  },
})

export const getItemCitationRoute = route({
  method: "GET",
  path: "/v1/items/{id}/citation",
  operationId: "getItemCitation",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ItemParamsSchema,
  query: VersionQuerySchema,
  response: ItemCitationResponseSchema,
  handler: async ({ principal, params, query, services }) => {
    if (!services.itemCitation) {
      throw new ProblemError(500, "internal", "Item citation service unavailable")
    }
    const citation = await services.itemCitation.getItemCitation(principal, params.id as Id<"itm">, {
      versionId: query.version as Id<"itv"> | undefined,
    })
    if (!citation) {
      throw new ProblemError(404, "not_found", {
        title: ITEM_NOT_FOUND_TITLE,
        detail: "The requested item citation was not found",
      })
    }
    return { status: 200, body: ItemCitationResponseSchema.parse(citation) }
  },
})

export const exportItemDirectRoute = route({
  method: "GET",
  path: "/v1/items/{id}/export",
  operationId: "exportItemDirect",
  permission: "export",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ItemParamsSchema,
  query: DirectExportQuerySchema,
  response: z.unknown(),
  handler: async ({ principal, params, query, services }) => {
    if (!services.directExport) {
      throw new ProblemError(500, "internal", "Direct export service unavailable")
    }
    // Synchronous in-memory direct export: writes no export row, job, or blob (AC-144)
    const rendered = await services.directExport.renderItemExport(principal, params.id as Id<"itm">, {
      format: query.format,
      view: query.view,
      versionId: query.version as Id<"itv"> | undefined,
    })
    if (!rendered) {
      throw new ProblemError(404, "not_found", {
        title: ITEM_NOT_FOUND_TITLE,
        detail: "The requested item was not found",
      })
    }
    return { rawResponse: toBinaryResponse(rendered) }
  },
})
