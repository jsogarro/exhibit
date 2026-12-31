import { z } from "zod"
import type { Services } from "../../core/compose"
import { commentTargets } from "../../core/domain/collections/types"
import { ProblemError } from "../problems"
import { route } from "../route"
import { editResponse, idParams, idResult, listOptions, pageInfo } from "./collections"

const subject = z.object({ targetType: z.enum(commentTargets), targetId: z.string().min(1) })
const anchor = z.object({ x: z.number(), y: z.number(), page: z.number().int().positive().optional() })
  .strict()
const content = z.string().trim().min(1)
const comment = subject.extend({
  id: z.string(),
  anchor: anchor.nullable(),
  itemVersionId: z.string().nullable(),
  body: z.string(),
  state: z.enum(["available", "in trash", "removed"]),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
})
const write = {
  permission: "comment:write",
  scope: "write",
  rateClass: "write",
  idempotency: "optional",
  singleUnit: true,
  response: idResult,
} as const

function comments(s: Services) {
  if (!s.comments) throw new ProblemError(503, "capability_unavailable", "Comment storage unavailable")
  return s.comments
}

export const commentRoutes = [
  route({
    method: "GET",
    path: "/v1/comments",
    operationId: "listComments",
    permission: "comment:read",
    scope: "read",
    rateClass: "read",
    readOnly: true,
    query: subject.extend(listOptions.shape),
    response: z.object({ data: z.array(comment), page: pageInfo }),
    handler: (c) => Promise.resolve({ body: comments(c.services).list(c.principal, c.query) }),
  }),
  route({
    ...write,
    method: "POST",
    path: "/v1/comments",
    operationId: "createComment",
    audit: "comment.create",
    body: subject.extend({
      body: content,
      itemVersionId: z.string().min(1).optional(),
      anchor: anchor.optional(),
    }).strict(),
    handler: async (c) =>
      editResponse(await comments(c.services).create(c.principal, { note: c.body, requestId: c.requestId }), 201),
  }),
  route({
    ...write,
    method: "PATCH",
    path: "/v1/comments/{id}",
    operationId: "updateComment",
    audit: "comment.update",
    params: idParams,
    body: z.object({ body: content }).strict(),
    handler: async (c) =>
      editResponse(
        await comments(c.services).change(c.principal, {
          id: c.params.id,
          action: "update",
          requestId: c.requestId,
          body: c.body.body,
        }),
      ),
  }),
  route({
    ...write,
    method: "DELETE",
    path: "/v1/comments/{id}",
    operationId: "deleteComment",
    audit: "comment.delete",
    params: idParams,
    handler: async (c) =>
      editResponse(
        await comments(c.services).change(c.principal, { id: c.params.id, action: "delete", requestId: c.requestId }),
      ),
  }),
  route({
    ...write,
    method: "POST",
    path: "/v1/comments/{id}/resolve",
    operationId: "resolveComment",
    audit: "comment.resolve",
    params: idParams,
    handler: async (c) =>
      editResponse(
        await comments(c.services).change(c.principal, { id: c.params.id, action: "resolve", requestId: c.requestId }),
      ),
  }),
]
