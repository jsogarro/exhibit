import { z } from "zod"

import { PrivacyLevelSchema } from "../../core/domain/ai/privacy"
import { ProblemError } from "../problems"
import { route } from "../route"

const ChatReadinessStateSchema = z.enum([
  "ready",
  "unavailable",
  "half_configured",
  "blocked_privacy",
  "missing_proof",
  "missing_key",
  "budget_unconfigured",
  "budget_exhausted",
])

const ChatLocalitySchema = z.enum(["local", "remote", "none"])

export const ChatCapabilitiesResponseSchema = z.object({
  ready: z.boolean(),
  state: ChatReadinessStateSchema,
  reason: z.string(),
  routeLocality: ChatLocalitySchema,
  proof: z.object({
    planVerified: z.boolean(),
    writeVerified: z.boolean(),
    tableVersion: z.string(),
  }),
  disclosure: z.object({
    destinationKind: ChatLocalitySchema,
    destinationOrigin: z.string().nullable(),
    destinationFingerprint: z.string(),
    privacyLevel: PrivacyLevelSchema,
    sends: z.array(z.enum(["question", "bounded_context", "permitted_evidence_text_and_metadata"])),
    staysLocal: z.array(z.enum(["source_pdfs", "page_images", "crops"])),
    summary: z.string(),
  }),
  limits: z.object({
    billable: z.boolean(),
    turnLimitMicros: z.number().int().nonnegative().nullable(),
    threadLimitMicros: z.number().int().nonnegative().nullable(),
    estimatedMaxTurnMicros: z.number().int().nonnegative().nullable(),
    minAttemptMicros: z.number().int().nonnegative().nullable(),
    remainingWorkspaceMicros: z.number().int().nonnegative().nullable(),
    remainingPrincipalMicros: z.number().int().nonnegative().nullable(),
  }),
  caps: z.object({
    maxModelCalls: z.number().int().positive(),
    maxRetrievalRounds: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
    timeoutMs: z.number().int().positive(),
  }),
})

export const getChatCapabilitiesRoute = route({
  method: "GET",
  path: "/v1/chat/capabilities",
  operationId: "getChatCapabilities",
  scope: "read",
  permission: "ask",
  rateClass: "read",
  readOnly: true,
  response: ChatCapabilitiesResponseSchema,
  handler: ({ services, principal }) => {
    if (!services.chat) {
      throw new ProblemError(503, "capability_unavailable", "Chat capability service unavailable")
    }
    return Promise.resolve({
      body: ChatCapabilitiesResponseSchema.parse(services.chat.getCapabilities(principal)),
    })
  },
})
