import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"

const ExportParamsSchema = z.object({
  id: z.string().min(1),
})

const ItemExportBody = z
  .object({
    subjectType: z.literal("item"),
    subjectId: z.string().min(1),
    format: z.enum(["csv", "tsv", "png"]),
    view: z.enum(["crop"]).optional(),
  })
  .strict()

const CreateExportBodySchema = z.discriminatedUnion("subjectType", [ItemExportBody, z.object({
  subjectType:z.literal("collection"), subjectId:z.string().min(1), format:z.literal("zip"),
}).strict()])

const ExportViewSchema = z.object({
  id: z.string(),
  subjectType: z.enum(["item","collection"]),
  subjectId: z.string(),
  format: z.enum(["csv", "tsv", "png", "zip"]),
  state: z.enum(["ready", "expired", "source_deleted"]),
  jobId: z.string().nullable(),
  assetId: z.string().nullable(),
  downloadUrl: z.string().nullable(),
  createdAt: z.string(),
})

const CreateExportResponseSchema = z.object({
  export: ExportViewSchema,
  job: z.object({
    id: z.string(),
    type: z.literal("export.render"),
    state: z.literal("queued"),
  }),
})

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

export const createExportRoute = route({
  method: "POST",
  path: "/v1/exports",
  operationId: "createExport",
  permission: "export",
  scope: "write",
  rateClass: "write",
  idempotency: "required",
  audit: "export.create",
  body: CreateExportBodySchema,
  response: CreateExportResponseSchema,
  handler: async ({ principal, body, requestId, services }) => {
    if (!services.exports) {
      throw new ProblemError(500, "internal", "Exports service unavailable")
    }
    const created = await services.exports.createExport(
      principal,
      body.subjectType === "collection" ? {...body, subjectId:body.subjectId as Id<"col">} : {
        subjectType: body.subjectType,
        subjectId: body.subjectId as Id<"itm">,
        format: body.format,
        view: body.view,
      },
      { requestId },
    )
    if (!created) {
      throw new ProblemError(404, "not_found", {
        title: "Subject not found",
        detail: "The export subject was not found",
      })
    }
    return {
      status: 202,
      headers: { Location: `/v1/jobs/${created.job.id}` },
      body: CreateExportResponseSchema.parse(created),
    }
  },
})

export const getExportRoute = route({
  method: "GET",
  path: "/v1/exports/{id}",
  operationId: "getExport",
  permission: "export",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ExportParamsSchema,
  response: ExportViewSchema,
  handler: async ({ principal, params, services }) => {
    if (!services.exports) {
      throw new ProblemError(500, "internal", "Exports service unavailable")
    }
    const view = await services.exports.getExport(principal, params.id)
    if (!view) {
      throw new ProblemError(404, "not_found", {
        title: "Export not found",
        detail: "The requested export was not found",
      })
    }
    return { status: 200, body: ExportViewSchema.parse(view) }
  },
})

export const downloadExportRoute = route({
  method: "GET",
  path: "/v1/exports/{id}/download",
  operationId: "downloadExport",
  permission: "export",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: ExportParamsSchema,
  response: z.unknown(),
  handler: async ({ principal, params, services }) => {
    if (!services.exports) {
      throw new ProblemError(500, "internal", "Exports service unavailable")
    }
    const res = await services.exports.downloadExport(principal, params.id)
    if (!res) {
      throw new ProblemError(404, "not_found", {
        title: "Export not found",
        detail: "The requested export file is not available",
      })
    }
    return { rawResponse: toBinaryResponse(res) }
  },
})
