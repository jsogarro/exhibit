import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"

const ItemSourceParamsSchema = z.object({
  id: z.string().min(1),
})

const SourceFieldSchema = z.enum([
  "title",
  "caption",
  "axis_label",
  "unit",
  "source_line",
  "publisher",
  "edition_date",
])

const ItemSourceQuerySchema = z.object({
  version: z.string().optional(),
  field: SourceFieldSchema.optional(),
  axisId: z.string().optional(),
  observationId: z.string().optional(),
  cellId: z.string().optional(),
})

const SourceBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
})

const ItemSourceTargetSchema = z.object({
  kind: z.enum(["item", "field", "observation", "cell"]),
  id: z.string().optional(),
  field: SourceFieldSchema.optional(),
  pageNo: z.number().int(),
  bbox: SourceBoxSchema.nullable(),
  value: z.string().nullable(),
})

const ItemSourceResponseSchema = z.object({
  itemId: z.string(),
  itemVersionId: z.string(),
  documentId: z.string(),
  documentVersionId: z.string(),
  documentTitle: z.string(),
  locator: z.string(),
  pageNo: z.number().int(),
  bbox: SourceBoxSchema.nullable(),
  pageWidthPt: z.number().nullable(),
  pageHeightPt: z.number().nullable(),
  pageAssetId: z.string().nullable(),
  pageUrl: z.string().nullable(),
  cropUrl: z.string(),
  pdfUrl: z.string(),
  target: ItemSourceTargetSchema.optional(),
})

export const getItemSourceRoute = route({
  method: "GET",
  path: "/v1/items/{id}/source",
  operationId: "getItemSource",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ItemSourceParamsSchema,
  query: ItemSourceQuerySchema,
  response: ItemSourceResponseSchema,
  mcp: { name: "get_item_source", readOnly: true },
  handler: async ({ principal, params, query, services }) => {
    if (!services.itemSource) {
      throw new ProblemError(500, "internal", "Item source service unavailable")
    }
    const resolved = await services.itemSource.getItemSource(principal, params.id as Id<"itm">, {
      versionId: query.version as Id<"itv"> | undefined,
      field: query.field,
      axisId: query.axisId,
      observationId: query.observationId,
      cellId: query.cellId,
    })
    if (!resolved) {
      throw new ProblemError(404, "not_found", {
        title: "Item source not found",
        detail: "The requested item source was not found",
      })
    }
    return { status: 200, body: ItemSourceResponseSchema.parse(resolved) }
  },
})
