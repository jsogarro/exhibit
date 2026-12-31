import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"
import { SearchFacetsSchema } from "./search"

const LimitQuerySchema = z.preprocess(
  (v) => (v === undefined || v === "" ? undefined : Number(v)),
  z.number().int().min(1).max(100).optional(),
)

const BrowseItemsQuerySchema = z.object({
  kind: z.enum(["chart", "table"]).optional(),
  documentId: z.string().optional(),
  publisher: z.string().optional(),
  series: z.string().optional(),
  editionFrom: z.string().optional(),
  editionTo: z.string().optional(),
  includeUndated: z.enum(["true", "false"]).optional(),
  collectionId: z.string().optional(),
  limit: LimitQuerySchema,
  cursor: z.string().optional(),
})

const BrowseItemSchema = z.object({
  itemId: z.string(),
  itemVersionId: z.string(),
  documentId: z.string(),
  documentVersionId: z.string(),
  documentTitle: z.string(),
  publisherName: z.string().nullable(),
  seriesName: z.string().nullable(),
  editionLabel: z.string().nullable(),
  editionPeriod: z.string().nullable(),
  pageNo: z.number().int(),
  ordinal: z.number().int(),
  kind: z.enum(["chart", "table"]),
  title: z.string(),
  caption: z.string().nullable(),
  summary: z.string(),
})

const BrowseItemsResponseSchema = z.object({
  data: z.array(BrowseItemSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  }),
  facets: SearchFacetsSchema,
  meta: z.object({
    requestId: z.string(),
  }),
})

const ItemDetailParamsSchema = z.object({
  id: z.string().min(1),
})

const ItemDetailQuerySchema = z.object({
  version: z.string().optional(),
})

const ItemDetailResponseSchema = z.object({
  itemId: z.string(),
  itemVersionId: z.string(),
  documentId: z.string(),
  documentVersionId: z.string(),
  documentTitle: z.string(),
  publisherName: z.string().nullable(),
  seriesName: z.string().nullable(),
  editionLabel: z.string().nullable(),
  editionPeriod: z.string().nullable(),
  pageNo: z.number().int(),
  ordinal: z.number().int(),
  kind: z.enum(["chart", "table"]),
  title: z.string(),
  titlePrinted: z.boolean(),
  summary: z.string(),
  status: z.enum(["staged", "live", "superseded"]),
  cropSha256: z.string().nullable(),
  pageImageSha256: z.string().nullable(),
  supersededBy: z.string().nullable(),
})

export const listItemsRoute = route({
  method: "GET",
  path: "/v1/items",
  operationId: "listItems",
  permission: "search",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  query: BrowseItemsQuerySchema,
  response: BrowseItemsResponseSchema,
  handler: async ({ principal, query, requestId, services }) => {
    if (!services.search) {
      throw new ProblemError(500, "internal", "Search service unavailable")
    }
    const res = await services.search.browseItems(
      principal,
      {
        filters: {
          kind: query.kind,
          documentId: query.documentId as Id<"doc"> | undefined,
          publisherId: query.publisher as Id<"pub"> | undefined,
          seriesId: query.series as Id<"pser"> | undefined,
          editionFrom: query.editionFrom,
          editionTo: query.editionTo,
          includeUndated: query.includeUndated === "true",
          collectionId: query.collectionId as Id<"col"> | undefined,
        },
        limit: query.limit,
        cursor: query.cursor,
      },
      { requestId },
    )
    return { status: 200, body: BrowseItemsResponseSchema.parse(res) }
  },
})

export const getItemRoute = route({
  method: "GET",
  path: "/v1/items/{id}",
  operationId: "getItem",
  permission: "search",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ItemDetailParamsSchema,
  query: ItemDetailQuerySchema,
  response: ItemDetailResponseSchema,
  mcp: { name: "get_item", readOnly: true },
  handler: async ({ principal, params, query, services }) => {
    if (!services.items) {
      throw new ProblemError(500, "internal", "Item service unavailable")
    }
    const resolved = await services.items.resolveItem(principal, params.id as Id<"itm">, {
      versionId: query.version as Id<"itv"> | undefined,
    })
    if (!resolved) {
      throw new ProblemError(404, "not_found", {
        title: "Item not found",
        detail: "The requested item was not found",
      })
    }
    return { status: 200, body: ItemDetailResponseSchema.parse(resolved) }
  },
})
