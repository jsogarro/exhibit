import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"
import { rethrowIngestProblem } from "./uploads"

const ApproveParamsSchema = z.object({
  id: z.string().min(1),
  vid: z.string().min(1),
})

const ApproveResponseSchema = z.object({
  documentId: z.string(),
  versionId: z.string(),
  jobId: z.string(),
  budgetMicros: z.number().int(),
  state: z.literal("queued"),
})

export const approveDocumentVersionRoute = route({
  method: "POST",
  path: "/v1/documents/{id}/versions/{vid}/start",
  operationId: "approveDocumentVersion",
  permission: "document:write",
  scope: "write",
  rateClass: "write",
  audit: "document_version.approve",
  idempotency: "optional",
  params: ApproveParamsSchema,
  response: ApproveResponseSchema,
  handler: async ({ principal, params, requestId, services }) => {
    if (!services.ingest) {
      throw new ProblemError(503, "capability_unavailable", "Ingest service unavailable")
    }
    try {
      const res = await services.ingest.approveDocumentVersion(
        principal,
        { documentId: params.id as Id<"doc">, versionId: params.vid as Id<"dv"> },
        { requestId },
      )
      return { status: 202, body: res, headers: { Location: `/v1/jobs/${res.jobId}` } }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})
