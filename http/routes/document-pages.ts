import { z } from "zod"

import { ProblemError } from "../problems"
import { route } from "../route"
import { SpanHighlightSchema } from "./conversations-schemas"

const PageParamsSchema = z.object({
  id: z.string().min(1),
  vid: z.string().min(1),
  pageNo: z.coerce.number().int().min(1),
})

const PageQuerySchema = z.object({
  spanId: z.string().min(1).max(64).optional(),
  normStart: z.coerce.number().int().nonnegative().optional(),
  normEnd: z.coerce.number().int().positive().optional(),
  textSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})

export const DocumentVersionPageResponseSchema = z.object({
  documentId: z.string(),
  documentVersionId: z.string(),
  documentTitle: z.string(),
  publisher: z.string().nullable(),
  editionLabel: z.string().nullable(),
  editionPeriod: z.string().nullable(),
  pageNo: z.number().int().min(1),
  pageCount: z.number().int().nullable(),
  widthPt: z.number().nullable(),
  heightPt: z.number().nullable(),
  rotation: z.number().int(),
  pageStatus: z.string(),
  hasText: z.boolean(),
  textSha256: z.string().nullable(),
  pageAssetId: z.string().nullable(),
  pageImageUrl: z.string().nullable(),
  pdfUrl: z.string(),
  snippet: z.string().nullable(),
  highlight: SpanHighlightSchema.nullable(),
})

export const getDocumentVersionPageRoute = route({
  method: "GET",
  path: "/v1/documents/{id}/versions/{vid}/pages/{pageNo}",
  operationId: "getDocumentVersionPage",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: PageParamsSchema,
  query: PageQuerySchema,
  response: DocumentVersionPageResponseSchema,
  handler: async ({ principal, params, query, services }) => {
    if (!services.pageSource) {
      throw new ProblemError(500, "internal", "Page source service unavailable")
    }
    const page = await services.pageSource.getDocumentVersionPage(principal, {
      documentId: params.id,
      versionId: params.vid,
      pageNo: params.pageNo,
      spanId: query.spanId,
      normStart: query.normStart,
      normEnd: query.normEnd,
      textSha256: query.textSha256,
    })
    if (!page) {
      throw new ProblemError(404, "not_found", {
        title: "Document page not found",
        detail: "The requested document page was not found",
      })
    }
    return {
      status: 200,
      body: DocumentVersionPageResponseSchema.parse(page),
      headers: { "Cache-Control": "private, no-store" },
    }
  },
})
