import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"

const SearchHitSchema = z.object({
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
  kind: z.enum(["chart", "table"]),
  title: z.string(),
  caption: z.string().nullable(),
  summary: z.string(),
  score: z.number(),
  matchedOn: z.array(z.enum(["title", "caption", "cells", "series", "pageContext", "vector"])),
  strength: z.enum(["strong", "weak"]),
  indexState: z.enum(["ready", "keyword_only"]),
  citation: z.object({
    documentId: z.string(),
    documentVersionId: z.string(),
    itemVersionId: z.string(),
    pageNo: z.number().int(),
  }),
})

const SearchGroupSchema = z.object({
  documentId: z.string(),
  documentTitle: z.string(),
  publisherName: z.string().nullable(),
  seriesName: z.string().nullable(),
  editionLabel: z.string().nullable(),
  editionPeriod: z.string().nullable(),
  hits: z.array(SearchHitSchema),
})

export const SearchFacetsSchema = z.object({
  kinds: z.object({ chart: z.number().int(), table: z.number().int() }),
  documents: z.array(z.object({ id: z.string(), title: z.string().nullable(), count: z.number().int() })),
  publishers: z.array(z.object({ id: z.string(), name: z.string(), count: z.number().int() })),
  series: z.array(z.object({ id: z.string(), publisherId: z.string(), name: z.string(), count: z.number().int() })),
  editions: z.array(z.object({ period: z.string(), count: z.number().int() })),
})

const SearchResponseSchema = z.object({
  data: z.array(SearchHitSchema),
  groups: z.array(SearchGroupSchema).optional(),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  }),
  facets: SearchFacetsSchema,
  meta: z.object({
    mode: z.enum(["keyword", "hybrid", "semantic"]),
    degraded: z.boolean(),
    degradedReason: z
      .enum(["semantic_unavailable", "index_building", "timeout", "index_stale", "rerank_skipped"])
      .nullable(),
    total: z.object({ value: z.number().int(), exact: z.boolean() }),
    depthLimited: z.boolean(),
    coverage: z.object({
      keywordReady: z.number().int(),
      vectorReady: z.number().int(),
      total: z.number().int(),
    }),
    droppedRatio: z.number(),
    abstained: z.boolean(),
    requestId: z.string(),
  }),
})

const LimitQuerySchema = z.preprocess(
  (v) => (v === undefined || v === "" ? undefined : Number(v)),
  z.number().int().min(1).max(100).optional(),
)

const GetSearchQuerySchema = z.object({
  q: z.string().max(300).optional(),
  mode: z.enum(["keyword", "hybrid", "semantic"]).optional(),
  kind: z.enum(["chart", "table"]).optional(),
  documentId: z.string().optional(),
  publisher: z.string().optional(),
  series: z.string().optional(),
  editionFrom: z.string().optional(),
  editionTo: z.string().optional(),
  includeUndated: z.enum(["true", "false"]).optional(),
  collectionId: z.string().optional(),
  groupBy: z.enum(["document"]).optional(),
  similarTo: z.string().optional(),
  limit: LimitQuerySchema,
  cursor: z.string().optional(),
})

const PostSearchBodySchema = z
  .object({
    q: z.string().max(300).optional(),
    mode: z.enum(["keyword", "hybrid", "semantic"]).optional(),
    filters: z
      .object({
        kind: z.enum(["chart", "table"]).optional(),
        documentId: z.string().optional(),
        publisherId: z.string().optional(),
        seriesId: z.string().optional(),
        editionFrom: z.string().optional(),
        editionTo: z.string().optional(),
        includeUndated: z.boolean().optional(),
        collectionId: z.string().optional(),
      })
      .strict()
      .optional(),
    groupBy: z.enum(["document"]).optional(),
    similarTo: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  })
  .strict()

const SuggestQuerySchema = z.object({
  q: z.string().max(200).optional(),
})

const SuggestResponseSchema = z.object({
  suggestions: z.array(z.string()),
})

export const getSearchRoute = route({
  method: "GET",
  path: "/v1/search",
  operationId: "searchItemsGet",
  permission: "search",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  query: GetSearchQuerySchema,
  response: SearchResponseSchema,
  handler: async ({ principal, query, requestId, services }) => {
    if (!services.search) {
      throw new ProblemError(500, "internal", "Search service unavailable")
    }
    if (query.mode === "hybrid" || query.mode === "semantic" || query.similarTo !== undefined) {
      throw new ProblemError(400, "mode_requires_post", {
        title: "Mode requires POST",
        detail: "hybrid, semantic, and similarTo searches require POST /v1/search",
      })
    }
    const result = await services.search.search(
      principal,
      {
        q: query.q,
        mode: "keyword",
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
        groupBy: query.groupBy,
        limit: query.limit,
        cursor: query.cursor,
      },
      { requestId },
    )
    return { status: 200, body: SearchResponseSchema.parse(result) }
  },
})

export const postSearchRoute = route({
  method: "POST",
  path: "/v1/search",
  operationId: "searchItems",
  permission: "search",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  body: PostSearchBodySchema,
  response: SearchResponseSchema,
  mcp: { name: "search_items", readOnly: true },
  handler: async ({ principal, body, requestId, services }) => {
    if (!services.search) {
      throw new ProblemError(500, "internal", "Search service unavailable")
    }
    const result = await services.search.search(
      principal,
      {
        q: body.q,
        mode: body.mode ?? "hybrid",
        filters: body.filters
          ? {
              kind: body.filters.kind,
              documentId: body.filters.documentId as Id<"doc"> | undefined,
              publisherId: body.filters.publisherId as Id<"pub"> | undefined,
              seriesId: body.filters.seriesId as Id<"pser"> | undefined,
              editionFrom: body.filters.editionFrom,
              editionTo: body.filters.editionTo,
              includeUndated: body.filters.includeUndated,
              collectionId: body.filters.collectionId as Id<"col"> | undefined,
            }
          : undefined,
        groupBy: body.groupBy,
        similarTo: body.similarTo as Id<"itv"> | undefined,
        limit: body.limit,
        cursor: body.cursor,
      },
      { requestId },
    )
    return { status: 200, body: SearchResponseSchema.parse(result) }
  },
})

export const suggestSearchRoute = route({
  method: "GET",
  path: "/v1/search/suggest",
  operationId: "suggestSearch",
  permission: "search",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  query: SuggestQuerySchema,
  response: SuggestResponseSchema,
  handler: async ({ principal, query, services }) => {
    if (!services.search) {
      throw new ProblemError(500, "internal", "Search service unavailable")
    }
    const result = await services.search.suggest(principal, query.q ?? "")
    return { status: 200, body: SuggestResponseSchema.parse(result) }
  },
})
