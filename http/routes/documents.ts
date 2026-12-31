import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"

const LimitQuerySchema = z.preprocess(
  (v) => (v === undefined || v === "" ? undefined : Number(v)),
  z.number().int().min(1).max(100).optional(),
)

const DocumentEstimateSchema = z.object({
  pages: z.number().int(),
  modelCalls: z.number().int().optional(),
  calls: z.number().int().optional(),
  costMicrosLow: z.number().int(),
  costMicrosHigh: z.number().int(),
})

export const DocumentSummarySchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  locator: z.string(),
  title: z.string().nullable(),
  publisherId: z.string().nullable(),
  publisherName: z.string().nullable(),
  seriesId: z.string().nullable(),
  seriesName: z.string().nullable(),
  editionId: z.string().nullable(),
  editionLabel: z.string().nullable(),
  editionPeriod: z.string().nullable(),
  publishedVersionId: z.string().nullable(),
  itemCount: z.number().int(),
  displayState: z.string(),
  estimate: DocumentEstimateSchema.nullable(),
  createdAt: z.string(),
  deletedAt: z.string().nullable(),
  purgeAt: z.string().nullable(),
})

const ListDocumentsQuerySchema = z.object({ limit: LimitQuerySchema, cursor: z.string().optional() })
const ListDocumentsResponseSchema = z.object({
  data: z.array(DocumentSummarySchema),
  page: z.object({ nextCursor: z.string().nullable(), hasMore: z.boolean() }),
})
const DocumentIdParamsSchema = z.object({ id: z.string().min(1) })
const DocumentVersionPdfParamsSchema = z.object({ id: z.string().min(1), vid: z.string().min(1) })
const DocumentVersionSummarySchema = z.object({
  id: z.string(),
  documentId: z.string(),
  versionNo: z.number().int(),
  state: z.string(),
  pageCount: z.number().int().nullable(),
  sizeBytes: z.number().int(),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
})
const ListDocumentVersionsResponseSchema = z.object({ data: z.array(DocumentVersionSummarySchema) })
const PatchDocumentBodySchema = z
  .object({
    title: z.string().min(1).max(500).optional(),
    locator: z.string().min(1).max(500).optional(),
    publisherId: z.string().nullable().optional(),
    seriesId: z.string().nullable().optional(),
    editionId: z.string().nullable().optional(),
  })
  .strict()
const DeleteDocumentQuerySchema = z.object({
  purge: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
})
const DeleteDocumentResponseSchema = z.object({
  documentId: z.string(),
  deletedAt: z.string(),
  purgeAt: z.string(),
  purgeJobId: z.string().nullable(),
})
const RestoreDocumentResponseSchema = z.object({
  documentId: z.string(),
  publishedVersionId: z.string().nullable(),
  enqueuedJobIds: z.array(z.string()),
})

const DOC_NOT_FOUND = "Document not found"
const DOCS_UNAVAILABLE = "Documents service unavailable"
const DOC_READ = "document:read" as const
const DOC_PATH = "/v1/documents/{id}"

export const listDocumentsRoute = route({
  method: "GET",
  path: "/v1/documents",
  operationId: "listDocuments",
  permission: DOC_READ,
  scope: "read",
  rateClass: "read",
  readOnly: true,
  query: ListDocumentsQuerySchema,
  response: ListDocumentsResponseSchema,
  mcp: { name: "list_documents", readOnly: true },
  handler: async ({ principal, query, services }) => {
    if (!services.documents) throw new ProblemError(500, "internal", DOCS_UNAVAILABLE)
    const res = await services.documents.listDocuments(principal, { limit: query.limit, cursor: query.cursor })
    return { status: 200, body: ListDocumentsResponseSchema.parse(res) }
  },
})

export const getDocumentRoute = route({
  method: "GET",
  path: DOC_PATH,
  operationId: "getDocument",
  permission: DOC_READ,
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: DocumentIdParamsSchema,
  response: DocumentSummarySchema,
  handler: async ({ principal, params, services }) => {
    if (!services.documents) throw new ProblemError(500, "internal", DOCS_UNAVAILABLE)
    const doc = await services.documents.getDocument(principal, params.id as Id<"doc">)
    if (!doc) throw new ProblemError(404, "not_found", { title: DOC_NOT_FOUND, detail: DOC_NOT_FOUND })
    return { status: 200, body: DocumentSummarySchema.parse(doc), headers: { ETag: doc.etag } }
  },
})

export const listDocumentVersionsRoute = route({
  method: "GET",
  path: "/v1/documents/{id}/versions",
  operationId: "listDocumentVersions",
  permission: DOC_READ,
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: DocumentIdParamsSchema,
  response: ListDocumentVersionsResponseSchema,
  handler: async ({ principal, params, services }) => {
    if (!services.documents) throw new ProblemError(500, "internal", DOCS_UNAVAILABLE)
    const versions = await services.documents.listVersions(principal, params.id as Id<"doc">)
    if (!versions) throw new ProblemError(404, "not_found", { title: DOC_NOT_FOUND, detail: DOC_NOT_FOUND })
    return { status: 200, body: { data: [...versions] } }
  },
})

export const getDocumentVersionPdfRoute = route({
  method: "GET",
  path: "/v1/documents/{id}/versions/{vid}/pdf",
  operationId: "getDocumentVersionPdf",
  permission: DOC_READ,
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: DocumentVersionPdfParamsSchema,
  response: z.unknown(),
  handler: async ({ principal, params, request, services }) => {
    if (!services.assets) throw new ProblemError(500, "internal", "Assets service unavailable")
    const res = await services.assets.getVersionPdf(principal, params.id, params.vid, {
      rangeHeader: request.headers.get("range"),
    })
    if (!res) {
      throw new ProblemError(404, "not_found", { title: "Document PDF not found", detail: "Document PDF not found" })
    }
    const bodyInit: BodyInit = res.body instanceof Uint8Array ? Buffer.from(res.body) : res.body
    return { rawResponse: new Response(bodyInit, { status: res.status, headers: new Headers(res.headers) }) }
  },
})

export const patchDocumentRoute = route({
  method: "PATCH",
  path: DOC_PATH,
  operationId: "updateDocument",
  permission: "document:write",
  scope: "write",
  rateClass: "write",
  audit: "document.update",
  idempotency: "optional",
  params: DocumentIdParamsSchema,
  body: PatchDocumentBodySchema,
  response: DocumentSummarySchema,
  handler: async ({ principal, params, body, request, requestId, services }) => {
    if (!services.documents) throw new ProblemError(500, "internal", DOCS_UNAVAILABLE)
    const out = await services.documents.updateDocument(
      principal,
      params.id as Id<"doc">,
      {
        title: body.title,
        locator: body.locator,
        publisherId: body.publisherId as Id<"pub"> | null | undefined,
        seriesId: body.seriesId as Id<"pser"> | null | undefined,
        editionId: body.editionId as Id<"edn"> | null | undefined,
      },
      { ifMatch: request.headers.get("if-match"), requestId },
    )
    if (out.status === "precondition_required") {
      throw new ProblemError(428, "precondition_required", {
        title: "If-Match required",
        detail: "If-Match header is required to update a document",
      })
    }
    if (out.status === "precondition_failed") {
      throw new ProblemError(412, "precondition_failed", {
        title: "ETag mismatch",
        detail: "The document has been modified since your last read",
      })
    }
    if (out.status === "not_found") {
      throw new ProblemError(404, "not_found", { title: DOC_NOT_FOUND, detail: DOC_NOT_FOUND })
    }
    return { status: 200, body: DocumentSummarySchema.parse(out.document), headers: { ETag: out.document.etag } }
  },
})

export const deleteDocumentRoute = route({
  method: "DELETE",
  path: DOC_PATH,
  operationId: "deleteDocument",
  permission: "document:delete",
  scope: "write",
  rateClass: "write",
  audit: "document.delete",
  idempotency: "optional",
  params: DocumentIdParamsSchema,
  query: DeleteDocumentQuerySchema,
  response: DeleteDocumentResponseSchema,
  handler: async ({ principal, params, query, requestId, services }) => {
    if (!services.deletion) throw new ProblemError(500, "internal", "Deletion service unavailable")
    const res = await services.deletion.trashDocument(principal, params.id as Id<"doc">, {
      requestId,
      purgeNow: query.purge,
    })
    if (!res) throw new ProblemError(404, "not_found", { title: DOC_NOT_FOUND, detail: DOC_NOT_FOUND })
    const headers: Record<string, string> = {}
    if (res.purgeJobId) headers.Location = `/v1/jobs/${res.purgeJobId}`
    return { status: 202, body: DeleteDocumentResponseSchema.parse(res), headers }
  },
})

export const restoreDocumentRoute = route({
  method: "POST",
  path: "/v1/documents/{id}:restore",
  operationId: "restoreDocument",
  permission: "document:write",
  scope: "write",
  rateClass: "write",
  audit: "document.restore",
  idempotency: "optional",
  params: DocumentIdParamsSchema,
  response: RestoreDocumentResponseSchema,
  handler: async ({ principal, params, requestId, services }) => {
    if (!services.deletion) throw new ProblemError(500, "internal", "Deletion service unavailable")
    const out = await services.deletion.restoreDocument(principal, params.id as Id<"doc">, { requestId })
    if (out.status === "not_found") {
      throw new ProblemError(404, "not_found", { title: DOC_NOT_FOUND, detail: DOC_NOT_FOUND })
    }
    if (out.status === "not_trashed" || out.status === "window_expired") {
      throw new ProblemError(409, "conflict", {
        title: "Cannot restore document",
        detail: out.status === "window_expired" ? "Trash window has expired" : "Document is not in trash",
      })
    }
    return { status: 200, body: RestoreDocumentResponseSchema.parse(out) }
  },
})
