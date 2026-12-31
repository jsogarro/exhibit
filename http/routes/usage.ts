import { z } from "zod"

import { ProblemError } from "../problems"
import { route } from "../route"

const UsageQuerySchema = z.object({
  from: z.string().min(1).optional(),
  to: z.string().min(1).optional(),
})

const UsageBySourceSchema = z.object({
  source: z.enum(["web", "api", "mcp", "job"]),
  costMicros: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
})

const UsageReportResponseSchema = z.object({
  totalCostMicros: z.number().int().nonnegative(),
  totalCalls: z.number().int().nonnegative(),
  bySource: z.array(UsageBySourceSchema),
})

const UsageLimitItemSchema = z.object({
  scope: z.enum(["workspace", "user", "api_key"]),
  scopeId: z.string().min(1),
  period: z.enum(["day", "month"]),
  limitMicros: z.number().int().nonnegative(),
  mode: z.enum(["block", "warn"]),
})

const UsageLimitsResponseSchema = z.object({
  data: z.array(UsageLimitItemSchema),
})

const PutUsageLimitsBodySchema = z.object({
  limits: z.array(UsageLimitItemSchema),
})

export const getUsageRoute = route({
  method: "GET",
  path: "/v1/usage",
  operationId: "getUsage",
  permission: "usage:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  query: UsageQuerySchema,
  response: UsageReportResponseSchema,
  handler: async ({ principal, query, services }) => {
    if (!services.usage) throw new ProblemError(500, "internal", "Usage service unavailable")
    const report = await services.usage.getReport(principal, { from: query.from, to: query.to })
    return {
      status: 200,
      body: {
        totalCostMicros: report.totalCostMicros,
        totalCalls: report.totalCalls,
        bySource: [...report.bySource],
      },
    }
  },
})

export const getUsageLimitsRoute = route({
  method: "GET",
  path: "/v1/usage/limits",
  operationId: "getUsageLimits",
  permission: "usage:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  response: UsageLimitsResponseSchema,
  handler: async ({ principal, services }) => {
    if (!services.usage) throw new ProblemError(500, "internal", "Usage service unavailable")
    const snap = await services.usage.listLimits(principal)
    return {
      status: 200,
      body: { data: [...snap.data] },
      headers: { ETag: snap.etag },
    }
  },
})

export const putUsageLimitsRoute = route({
  method: "PUT",
  path: "/v1/usage/limits",
  operationId: "putUsageLimits",
  permission: "settings:manage",
  scope: "admin",
  rateClass: "write",
  audit: "usage_limits.update",
  idempotency: "optional",
  body: PutUsageLimitsBodySchema,
  response: UsageLimitsResponseSchema,
  handler: async ({ principal, body, request, requestId, services }) => {
    if (!services.usage) throw new ProblemError(500, "internal", "Usage service unavailable")
    const out = await services.usage.replaceLimits(principal, body.limits, {
      ifMatch: request.headers.get("if-match"),
      requestId,
    })
    if (out.status === "precondition_required") {
      throw new ProblemError(428, "precondition_required", {
        title: "If-Match required",
        detail: "If-Match header is required to update usage limits",
      })
    }
    if (out.status === "precondition_failed") {
      throw new ProblemError(412, "precondition_failed", {
        title: "ETag mismatch",
        detail: "Usage limits have changed since your last read",
      })
    }
    return {
      status: 200,
      body: { data: [...out.data] },
      headers: { ETag: out.etag },
    }
  },
})
