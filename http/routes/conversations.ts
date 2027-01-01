import { z } from "zod"

import { ConversationServiceError } from "../../core/application/chat/errors"
import type { Services } from "../../core/compose"
import { ProblemError } from "../problems"
import { route } from "../route"
import {
  ConversationDetailSchema,
  ConversationSummarySchema,
  DetailQuerySchema,
  IdParamsSchema,
  ListQuerySchema,
  PageInfoSchema,
  TurnSchema,
  TurnStateSchema,
} from "./conversations-schemas"

function conversationService(services: Services) {
  if (!services.conversations) {
    throw new ProblemError(503, "capability_unavailable", "Conversation service unavailable")
  }
  return services.conversations
}

function mapConversationError(err: unknown): never {
  if (err instanceof ConversationServiceError) {
    throw new ProblemError(err.status, err.code, {
      title: err.title,
      detail: err.message,
      ...(err.headers ? { headers: err.headers } : {}),
    })
  }
  throw err
}

export const conversationRoutes = [
  route({
    method: "POST",
    path: "/v1/conversations",
    operationId: "createConversation",
    scope: "ask",
    permission: "ask",
    rateClass: "write",
    audit: "conversation.create",
    idempotency: "optional",
    body: z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
        sources: z
          .array(
            z
              .object({
                documentId: z.string().min(1),
                documentVersionId: z.string().min(1),
              })
              .strict(),
          )
          .min(1)
          .max(50),
      })
      .strict(),
    response: ConversationSummarySchema,
    successStatus: 201,
    handler: async ({ services, principal, body, requestId }) => {
      try {
        const created = await conversationService(services).create(principal, body, requestId)
        return { status: 201, body: ConversationSummarySchema.parse(created) }
      } catch (err) {
        mapConversationError(err)
      }
    },
  }),
  route({
    method: "GET",
    path: "/v1/conversations",
    operationId: "listConversations",
    scope: "read",
    permission: "ask",
    rateClass: "read",
    readOnly: true,
    query: ListQuerySchema,
    response: z.object({ data: z.array(ConversationSummarySchema), page: PageInfoSchema }),
    handler: ({ services, principal, query }) => {
      try {
        const result = conversationService(services).list(principal, query)
        return Promise.resolve({
          body: { data: result.data.map((c) => ConversationSummarySchema.parse(c)), page: result.page },
        })
      } catch (err) {
        mapConversationError(err)
      }
    },
  }),
  route({
    method: "GET",
    path: "/v1/conversations/{id}",
    operationId: "getConversation",
    scope: "read",
    permission: "ask",
    rateClass: "read",
    readOnly: true,
    params: IdParamsSchema,
    query: DetailQuerySchema,
    response: ConversationDetailSchema,
    handler: ({ services, principal, params, query }) => {
      try {
        const detail = conversationService(services).get(principal, params.id, query)
        if (!detail) throw new ProblemError(404, "not_found", "Conversation not found")
        return Promise.resolve({ body: ConversationDetailSchema.parse(detail) })
      } catch (err) {
        mapConversationError(err)
      }
    },
  }),
  route({
    method: "POST",
    path: "/v1/conversations/{id}/turns",
    operationId: "appendConversationTurn",
    scope: "ask",
    permission: "ask",
    rateClass: "ask",
    audit: "conversation.turn.create",
    idempotency: "required",
    params: IdParamsSchema,
    body: z
      .object({
        question: z.string().trim().min(1).max(2000),
        includeSuspect: z.boolean().optional(),
        retryOfTurnId: z.string().min(1).optional(),
        expectedDestinationFingerprint: z.string().min(1).optional(),
      })
      .strict(),
    response: TurnSchema,
    successStatus: 202,
    handler: async ({ services, principal, params, body, requestId, request }) => {
      try {
        const source = request.headers.has("idempotency-key") ? "api" : "mcp"
        const turn = await conversationService(services).appendTurn(principal, {
          conversationId: params.id,
          input: body,
          requestId,
          source,
        })
        return { status: 202, body: TurnSchema.parse(turn) }
      } catch (err) {
        mapConversationError(err)
      }
    },
  }),
  route({
    method: "POST",
    path: "/v1/conversations/{id}/stop",
    operationId: "stopConversation",
    scope: "write",
    permission: "ask",
    rateClass: "write",
    audit: "conversation.stop",
    idempotency: "optional",
    params: IdParamsSchema,
    response: z.object({
      conversationId: z.string(),
      stopped: z.boolean(),
      turnId: z.string().nullable(),
      askId: z.string().nullable(),
      state: TurnStateSchema.nullable(),
    }),
    handler: async ({ services, principal, params, requestId }) => {
      try {
        const res = await conversationService(services).stop(principal, params.id, requestId)
        return { status: 200, body: res }
      } catch (err) {
        mapConversationError(err)
      }
    },
  }),
  route({
    method: "DELETE",
    path: "/v1/conversations/{id}",
    operationId: "deleteConversation",
    scope: "write",
    permission: "ask",
    rateClass: "write",
    audit: "conversation.delete",
    idempotency: "optional",
    params: IdParamsSchema,
    response: z.object({ id: z.string() }),
    handler: async ({ services, principal, params, requestId }) => {
      try {
        const res = await conversationService(services).remove(principal, params.id, requestId)
        return { status: 200, body: res }
      } catch (err) {
        mapConversationError(err)
      }
    },
  }),
]
