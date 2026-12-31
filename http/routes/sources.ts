import { z } from "zod"

import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"
import { rethrowIngestProblem } from "./uploads"

const INGEST_UNAVAILABLE = "Ingest service unavailable"
const SOURCES_ID_PATH = "/v1/sources/{id}" as const
const DOC_WRITE_PERM = "document:write" as const

const SourceViewSchema = z.object({
  id: z.string(),
  kind: z.enum(["upload", "local_folder", "s3_prefix"]),
  name: z.string(),
  configJson: z.string(),
  state: z.enum(["active", "paused", "error"]),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
})

const SourceListResponseSchema = z.object({ data: z.array(SourceViewSchema) })
const CreateSourceBodySchema = z.object({
  kind: z.literal("local_folder"),
  name: z.string().min(1).max(200),
  rootPath: z.string().min(1).max(1024),
  pollMinutes: z.number().int().positive().max(1440).optional(),
})
const UpdateSourceBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  rootPath: z.string().min(1).max(1024).optional(),
  pollMinutes: z.number().int().positive().max(1440).optional(),
  state: z.enum(["active", "paused"]).optional(),
})
const SourceIdParamsSchema = z.object({ id: z.string().min(1) })
const DeleteSourceResponseSchema = z.object({ deleted: z.boolean(), id: z.string() })
const SyncSourceBodySchema = z.object({}).optional()
const SyncSourceResponseSchema = z.object({ sourceId: z.string(), jobId: z.string() })

export const listSourcesRoute = route({
  method: "GET",
  path: "/v1/sources",
  operationId: "listSources",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  response: SourceListResponseSchema,
  handler: async ({ principal, services }) => {
    if (!services.ingest) throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    const sources = await services.ingest.listSources(principal)
    return { status: 200, body: { data: [...sources] } }
  },
})

export const createSourceRoute = route({
  method: "POST",
  path: "/v1/sources",
  operationId: "createSource",
  permission: DOC_WRITE_PERM,
  scope: "write",
  rateClass: "write",
  audit: "source.create",
  idempotency: "optional",
  body: CreateSourceBodySchema,
  response: SourceViewSchema,
  handler: async ({ principal, body, requestId, services }) => {
    if (!services.ingest) throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    try {
      const created = await services.ingest.createFolderSource(
        principal,
        { name: body.name, rootPath: body.rootPath, pollMinutes: body.pollMinutes },
        { requestId },
      )
      return { status: 201, body: created }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const updateSourceRoute = route({
  method: "PATCH",
  path: SOURCES_ID_PATH,
  operationId: "updateSource",
  permission: DOC_WRITE_PERM,
  scope: "write",
  rateClass: "write",
  audit: "source.update",
  idempotency: "optional",
  params: SourceIdParamsSchema,
  body: UpdateSourceBodySchema,
  response: SourceViewSchema,
  handler: async ({ principal, params, body, requestId, services }) => {
    if (!services.ingest) throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    try {
      const updated = await services.ingest.updateSource(
        principal,
        { sourceId: params.id as Id<"src">, ...body },
        { requestId },
      )
      if (!updated) throw new ProblemError(404, "not_found", "Source not found")
      return { status: 200, body: updated }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})

export const deleteSourceRoute = route({
  method: "DELETE",
  path: SOURCES_ID_PATH,
  operationId: "deleteSource",
  permission: DOC_WRITE_PERM,
  scope: "write",
  rateClass: "write",
  audit: "source.delete",
  idempotency: "optional",
  params: SourceIdParamsSchema,
  response: DeleteSourceResponseSchema,
  handler: async ({ principal, params, requestId, services }) => {
    if (!services.ingest) throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    const deleted = await services.ingest.deleteSource(principal, params.id as Id<"src">, { requestId })
    if (!deleted) throw new ProblemError(404, "not_found", "Source not found")
    return { status: 200, body: { deleted: true, id: params.id } }
  },
})

export const syncSourceRoute = route({
  method: "POST",
  path: "/v1/sources/{id}/sync",
  operationId: "syncSource",
  permission: DOC_WRITE_PERM,
  scope: "write",
  rateClass: "write",
  audit: "source.sync",
  idempotency: "optional",
  params: SourceIdParamsSchema,
  body: SyncSourceBodySchema,
  response: SyncSourceResponseSchema,
  handler: async ({ principal, params, requestId, services }) => {
    if (!services.ingest) throw new ProblemError(503, "capability_unavailable", INGEST_UNAVAILABLE)
    try {
      const res = await services.ingest.triggerSourceSync(principal, params.id as Id<"src">, { requestId })
      return { status: 202, body: res, headers: { Location: `/v1/jobs/${res.jobId}` } }
    } catch (err) {
      rethrowIngestProblem(err)
    }
  },
})
