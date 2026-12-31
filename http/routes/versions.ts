import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"
import { rethrowIngestProblem } from "./uploads"

const VersionParamsSchema = z.object({
  id: z.string().min(1),
  vid: z.string().min(1),
})

const RetryBodySchema = z.object({
  pages: z.array(z.number().int().positive()).min(1).optional(),
})

const RetryResponseSchema = z.object({
  documentId: z.string(),
  versionId: z.string(),
  jobId: z.string(),
  pages: z.array(z.number().int().positive()).nullable(),
  state: z.literal("queued"),
})

const CancelResponseSchema = z.object({
  documentId: z.string(),
  versionId: z.string(),
  canceledJobs: z.number().int().nonnegative(),
  state: z.literal("canceled"),
})

const ReapproveBodySchema = z.object({
  budgetMicros: z.number().int().positive(),
})

const ReapproveResponseSchema = z.object({
  documentId: z.string(),
  versionId: z.string(),
  jobId: z.string(),
  budgetMicros: z.number().int().positive(),
  state: z.literal("queued"),
})

export const retryDocumentVersionRoute = route({
  method: "POST",
  path: "/v1/documents/{id}/versions/{vid}/retry",
  operationId: "retryDocumentVersion",
  permission: "document:write",
  scope: "write",
  rateClass: "write",
  audit: "document_version.retry",
  idempotency: "optional",
  params: VersionParamsSchema,
  body: RetryBodySchema,
  response: RetryResponseSchema,
  handler: async ({ principal, params, body, requestId, services }) => {
    if (!services.versions) {
      throw new ProblemError(503, "capability_unavailable", "Version service unavailable")
    }
    try {
      const res = await services.versions.retry(
        principal,
        {
          documentId: params.id as Id<"doc">,
          versionId: params.vid as Id<"dv">,
          pages: body.pages,
        },
        { requestId },
      )
      return {
        status: 202,
        body: { ...res, pages: res.pages ? [...res.pages] : null },
        headers: { Location: `/v1/jobs/${res.jobId}` },
      }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const cancelDocumentVersionRoute = route({
  method: "POST",
  path: "/v1/documents/{id}/versions/{vid}/cancel",
  operationId: "cancelDocumentVersion",
  permission: "document:write",
  scope: "write",
  rateClass: "write",
  audit: "document_version.cancel",
  idempotency: "optional",
  params: VersionParamsSchema,
  response: CancelResponseSchema,
  handler: async ({ principal, params, requestId, services }) => {
    if (!services.versions) {
      throw new ProblemError(503, "capability_unavailable", "Version service unavailable")
    }
    try {
      const res = await services.versions.cancel(
        principal,
        {
          documentId: params.id as Id<"doc">,
          versionId: params.vid as Id<"dv">,
        },
        { requestId },
      )
      return { status: 200, body: res }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const reapproveDocumentVersionRoute = route({
  method: "POST",
  path: "/v1/documents/{id}/versions/{vid}/reapprove",
  operationId: "reapproveDocumentVersion",
  permission: "document:write",
  scope: "write",
  rateClass: "write",
  audit: "document_version.reapprove",
  idempotency: "optional",
  params: VersionParamsSchema,
  body: ReapproveBodySchema,
  response: ReapproveResponseSchema,
  handler: async ({ principal, params, body, requestId, services }) => {
    if (!services.versions) {
      throw new ProblemError(503, "capability_unavailable", "Version service unavailable")
    }
    try {
      const res = await services.versions.reapprove(
        principal,
        {
          documentId: params.id as Id<"doc">,
          versionId: params.vid as Id<"dv">,
          budgetMicros: body.budgetMicros,
        },
        { requestId },
      )
      return { status: 202, body: res, headers: { Location: `/v1/jobs/${res.jobId}` } }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})
