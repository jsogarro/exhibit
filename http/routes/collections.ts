import { z } from "zod"
import type { Services } from "../../core/compose"
import { memberKinds } from "../../core/domain/collections/types"
import type { EditResult, Failure } from "../../core/application/collections/transaction"
import { ProblemError } from "../problems"
import { route } from "../route"

export const idParams = z.object({ id: z.string().min(1) })
export const idResult = z.object({ id: z.string() })
export const listOptions = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).optional(),
})
export const pageInfo = z.object({ hasMore: z.boolean(), nextCursor: z.string().nullable() })
const field = z.string().trim().min(1)
const boardFields = z.object({ name: field, description: z.string().nullable().optional() }).strict()
const summary = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  etag: z.string(),
  count: z.number(),
  updatedAt: z.string(),
  createdAt: z.string(),
})
const entry = z.object({
  id: z.string(),
  position: z.number(),
  memberType: z.enum(memberKinds),
  memberId: z.string().nullable(),
  itemVersionId: z.string().nullable(),
  title: z.string().nullable(),
  page: z.number().nullable(),
  state: z.enum(["available", "in trash", "pruned", "removed"]),
})
const write = {
  scope: "write",
  permission: "collection:write",
  rateClass: "write",
  idempotency: "optional",
  singleUnit: true,
  response: idResult,
} as const
const read = {
  method: "GET",
  scope: "read",
  permission: "collection:read",
  rateClass: "read",
  readOnly: true,
} as const
const statusFor: Record<Failure, number> = {
  not_found: 404,
  precondition_failed: 412,
  precondition_required: 428,
  invalid_parameter: 400,
  duplicate: 409,
}

export function editResponse<T>(result: EditResult<T>, status = 200) {
  if ("error" in result) {
    throw new ProblemError(statusFor[result.error], result.error, result.error.replaceAll("_", " "))
  }
  return { status, body: result.body }
}

function boards(s: Services) {
  if (!s.collections) throw new ProblemError(503, "capability_unavailable", "Collection storage unavailable")
  return s.collections
}

export const collectionRoutes = [
  route({
    ...read,
    path: "/v1/collections",
    operationId: "listCollections",
    mcp: { name: "list_collections", readOnly: true },
    query: listOptions,
    response: z.object({ data: z.array(summary), page: pageInfo }),
    handler: ({ services, principal, query }) => Promise.resolve({ body: boards(services).list(principal, query) }),
  }),
  route({
    ...read,
    path: "/v1/collections/{id}",
    operationId: "getCollection",
    mcp: { name: "get_collection", readOnly: true },
    params: idParams,
    response: summary.extend({ entries: z.array(entry) }),
    handler: ({ services, principal, params }) => {
      const body = boards(services).get(principal, params.id)
      if (!body) throw new ProblemError(404, "not_found", "Collection not found")
      return Promise.resolve({ body, headers: { ETag: body.etag } })
    },
  }),
  route({
    ...write,
    method: "POST",
    path: "/v1/collections",
    operationId: "createCollection",
    audit: "collection.create",
    body: boardFields,
    handler: async (c) => editResponse(await boards(c.services).create(c.principal, c.body, c.requestId), 201),
  }),
  route({
    ...write,
    method: "PATCH",
    path: "/v1/collections/{id}",
    operationId: "updateCollection",
    audit: "collection.update",
    params: idParams,
    body: boardFields.partial(),
    handler: async (c) =>
      editResponse(
        await boards(c.services).change(c.principal, {
          id: c.params.id,
          patch: c.body,
          tag: c.request.headers.get("if-match"),
          requestId: c.requestId,
        }),
      ),
  }),
  route({
    ...write,
    method: "DELETE",
    path: "/v1/collections/{id}",
    operationId: "deleteCollection",
    audit: "collection.delete",
    params: idParams,
    handler: async (c) =>
      editResponse(
        await boards(c.services).change(c.principal, {
          id: c.params.id,
          patch: null,
          tag: c.request.headers.get("if-match"),
          requestId: c.requestId,
        }),
      ),
  }),
  route({
    ...write,
    method: "POST",
    path: "/v1/collections/{id}/entries",
    operationId: "addCollectionEntry",
    audit: "collection.add",
    params: idParams,
    body: z.object({
      memberType: z.enum(memberKinds),
      memberId: field,
      pinnedItemVersionId: field.optional(),
    }).strict(),
    handler: async (c) =>
      editResponse(
        await boards(c.services).add(c.principal, { id: c.params.id, input: c.body, requestId: c.requestId }),
        201,
      ),
  }),
  route({
    ...write,
    method: "DELETE",
    path: "/v1/collections/{id}/entries/{entryId}",
    operationId: "removeCollectionEntry",
    audit: "collection.remove",
    params: idParams.extend({ entryId: field }),
    handler: async (c) =>
      editResponse(
        await boards(c.services).remove(c.principal, { id: c.params.id, entry: c.params.entryId, requestId: c.requestId }),
      ),
  }),
]
