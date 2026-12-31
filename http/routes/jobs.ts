import { z } from "zod"

import { principalActorId, toWorkspaceScope } from "../../core/application/local/principal"
import type { Id } from "../../core/domain/ids"
import { ProblemError } from "../problems"
import { route } from "../route"
import { createJobSseResponse } from "../sse"

export const JobViewSchema = z.object({
  id: z.string(),
  type: z.string(),
  state: z.enum(["queued", "leased", "succeeded", "failed", "dead", "canceled"]),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  cancelRequestedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  progress: z.unknown(),
  error: z.unknown(),
})

const JobListQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) {
        return 24
      }
      if (!/^\d+$/.test(raw)) {
        ctx.addIssue({ code: "custom", message: "limit must be an integer between 1 and 100" })
        return z.NEVER
      }
      const n = Number(raw)
      if (!Number.isSafeInteger(n) || n < 1 || n > 100) {
        ctx.addIssue({ code: "custom", message: "limit must be between 1 and 100" })
        return z.NEVER
      }
      return n
    }),
})

const JobListResponseSchema = z.object({
  data: z.array(JobViewSchema),
  page: z.object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  }),
})

const JobIdParamsSchema = z.object({
  id: z.string().min(1),
})

export const listJobsRoute = route({
  method: "GET",
  path: "/v1/jobs",
  operationId: "listJobs",
  permission: "job:read",
  scope: "read",
  rateClass: "read",
  query: JobListQuerySchema,
  response: JobListResponseSchema,
  handler: async ({ principal, query, services }) => {
    const res = await services.jobs.list(principal, { cursor: query.cursor, limit: query.limit })
    return { body: { data: [...res.data], page: res.page } }
  },
})

const JOB_NOT_FOUND = "Job not found"

export const getJobRoute = route({
  method: "GET",
  path: "/v1/jobs/{id}",
  operationId: "getJob",
  permission: "job:read",
  scope: "read",
  rateClass: "read",
  params: JobIdParamsSchema,
  response: JobViewSchema,
  handler: async ({ principal, params, services }) => {
    const job = await services.jobs.get(principal, params.id as Id<"job">)
    if (!job) {
      throw new ProblemError(404, "not_found", { title: JOB_NOT_FOUND, detail: JOB_NOT_FOUND })
    }
    return { body: job }
  },
})

export const cancelJobRoute = route({
  method: "POST",
  path: "/v1/jobs/{id}/cancel",
  operationId: "cancelJob",
  permission: "job:write",
  scope: "write",
  rateClass: "write",
  audit: "job.cancel",
  idempotency: "optional",
  params: JobIdParamsSchema,
  response: JobViewSchema,
  handler: async ({ principal, params, requestId, services }) => {
    const res = await services.jobs.cancel(principal, params.id as Id<"job">, { requestId })
    if (res.status === "not_found") {
      throw new ProblemError(404, "not_found", { title: JOB_NOT_FOUND, detail: JOB_NOT_FOUND })
    }
    if (res.status === "conflict" || !res.job) {
      throw new ProblemError(409, "conflict", {
        title: "Job already finished",
        detail: "A finished job cannot be canceled",
      })
    }
    return { status: 200, body: res.job }
  },
})

export const jobEventsRoute = route({
  method: "GET",
  path: "/v1/jobs/{id}/events",
  operationId: "streamJobEvents",
  permission: "job:read",
  scope: "read",
  rateClass: "stream",
  params: JobIdParamsSchema,
  response: z.string(),
  handler: async ({ principal, params, request, services, sseHub }) => {
    const id = params.id as Id<"job">
    const existing = await services.jobs.get(principal, id)
    if (!existing) {
      throw new ProblemError(404, "not_found", { title: JOB_NOT_FOUND, detail: JOB_NOT_FOUND })
    }
    const scope = toWorkspaceScope(principal, "sse")
    const principalKey = `${scope.workspaceId}:${principalActorId(principal)}`
    try {
      const rawResponse = createJobSseResponse({
        request,
        sseHub,
        principalKey,
        loadJob: () => services.jobs.get(principal, id),
        loadEvents: (afterSeq) => services.jobs.events(principal, id, afterSeq),
      })
      return { rawResponse }
    } catch (err) {
      if (err instanceof Error && (err as { readonly code?: string }).code === "sse_stream_limit") {
        throw new ProblemError(429, "rate_limited", {
          title: "Too Many Streams",
          detail: "Concurrent SSE stream limit exceeded",
          headers: { "Retry-After": "5" },
        })
      }
      throw err
    }
  },
})
