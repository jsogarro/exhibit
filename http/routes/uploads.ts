import { z } from "zod"

import { IngestError } from "../../core/application/ingest/inbox"
import type { Id } from "../../core/domain/ids"
import { type ProblemCode, PROBLEM_CODES, ProblemError } from "../problems"
import { route } from "../route"

const KNOWN_CODES = new Set<string>(PROBLEM_CODES)
const INGEST_UNAVAILABLE = "Ingest service unavailable"

function isIngestErrorLike(err: unknown): err is IngestError {
  if (err instanceof IngestError) return true
  if (!(err instanceof Error) || err.name !== "IngestError") return false
  const rec = err as unknown as {
    readonly status?: unknown
    readonly code?: unknown
    readonly title?: unknown
  }
  return typeof rec.status === "number" && typeof rec.code === "string" && typeof rec.title === "string"
}

export function rethrowIngestProblem(err: unknown): never {
  if (isIngestErrorLike(err)) {
    const code: ProblemCode = KNOWN_CODES.has(err.code) ? (err.code as ProblemCode) : "internal"
    throw new ProblemError(err.status, code, {
      title: err.title,
      detail: err.message,
      duplicateOfDocumentId: err.duplicateOfDocumentId,
      rejectionCode: err.rejectionCode,
    })
  }
  throw err
}

const CreateUploadBodySchema = z.object({
  filename: z.string().min(1).max(512),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  contentType: z.string().min(1).max(128).optional(),
  batchId: z.string().min(1).optional(),
  sourceId: z.string().min(1).optional(),
  locator: z.string().min(1).max(1024).optional(),
})

const CreateUploadResponseSchema = z.object({
  id: z.string(),
  batchId: z.string(),
  uploadUrl: z.string(),
  method: z.literal("PUT"),
  expiresAt: z.string(),
})

const UploadIdParamsSchema = z.object({
  id: z.string().min(1),
})

const UploadContentResponseSchema = z.object({
  id: z.string(),
  sha256: z.string(),
  sizeBytes: z.number().int(),
  state: z.literal("hashing"),
})

const CompleteUploadBodySchema = z.object({
  autoStart: z.boolean().optional(),
})

const EstimateSchema = z.object({
  pages: z.number().int(),
  calls: z.number().int(),
  costMicrosLow: z.number().int(),
  costMicrosHigh: z.number().int(),
  lowUsd: z.number(),
  highUsd: z.number(),
  densityVersion: z.string(),
  placeholder: z.boolean(),
})

const CompleteUploadResponseSchema = z.object({
  inboxItemId: z.string(),
  jobId: z.string(),
  duplicate: z.literal(false),
  estimate: EstimateSchema,
})

const GetUploadResponseSchema = z.object({
  id: z.string(),
  batchId: z.string().nullable(),
  filename: z.string(),
  locator: z.string(),
  state: z.string(),
  sha256: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  rejectionCode: z.string().nullable(),
  duplicateOfDocumentId: z.string().nullable(),
  documentId: z.string().nullable(),
  documentVersionId: z.string().nullable(),
  expiresAt: z.string().nullable(),
})

export const createUploadRoute = route({
  method: "POST",
  path: "/v1/uploads",
  operationId: "createUpload",
  permission: "document:write",
  scope: "write",
  rateClass: "upload",
  audit: "upload.create",
  idempotency: "optional",
  body: CreateUploadBodySchema,
  response: CreateUploadResponseSchema,
  handler: async ({ principal, body, requestId, services }) => {
    if (!services.ingest) {
      throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    }
    try {
      const res = await services.ingest.createUpload(
        principal,
        {
          filename: body.filename,
          bytes: body.bytes,
          sha256: body.sha256,
          contentType: body.contentType,
          batchId: body.batchId as Id<"upb"> | undefined,
          sourceId: body.sourceId as Id<"src"> | undefined,
          locator: body.locator,
        },
        { requestId },
      )
      return { status: 201, body: res }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const uploadContentRoute = route({
  method: "PUT",
  path: "/v1/uploads/{id}/content",
  operationId: "uploadContent",
  permission: "document:write",
  scope: "write",
  rateClass: "upload",
  audit: "upload.content",
  idempotency: "optional",
  streamBody: true,
  params: UploadIdParamsSchema,
  response: UploadContentResponseSchema,
  handler: async ({ principal, params, request, requestId, services }) => {
    if (!services.ingest) {
      throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    }
    try {
      const res = await services.ingest.uploadContent(
        principal,
        { inboxItemId: params.id as Id<"up">, stream: request.body },
        { requestId },
      )
      return { status: 200, body: res }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const completeUploadRoute = route({
  method: "POST",
  path: "/v1/uploads/{id}/complete",
  operationId: "completeUpload",
  permission: "document:write",
  scope: "write",
  rateClass: "upload",
  audit: "upload.complete",
  idempotency: "required",
  params: UploadIdParamsSchema,
  body: CompleteUploadBodySchema,
  response: CompleteUploadResponseSchema,
  handler: async ({ principal, params, body, requestId, services }) => {
    if (!services.ingest) {
      throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    }
    try {
      const res = await services.ingest.completeUpload(
        principal,
        { inboxItemId: params.id as Id<"up">, autoStart: body.autoStart },
        { requestId },
      )
      return {
        status: 202,
        body: res,
        headers: { Location: `/v1/jobs/${res.jobId}` },
      }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const getUploadRoute = route({
  method: "GET",
  path: "/v1/uploads/{id}",
  operationId: "getUpload",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  params: UploadIdParamsSchema,
  response: GetUploadResponseSchema,
  handler: async ({ principal, params, services }) => {
    if (!services.ingest) {
      throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    }
    const item = await services.ingest.getUpload(principal, params.id as Id<"up">)
    if (!item) {
      throw new ProblemError(404, "not_found", "Upload session not found")
    }
    return {
      status: 200,
      body: {
        id: item.id,
        batchId: item.batchId,
        filename: item.filename,
        locator: item.locator,
        state: item.state,
        sha256: item.sha256,
        sizeBytes: item.sizeBytes,
        rejectionCode: item.rejectionCode,
        duplicateOfDocumentId: item.duplicateOfDocumentId,
        documentId: item.documentId,
        documentVersionId: item.documentVersionId,
        expiresAt: item.expiresAt,
      },
    }
  },
})
