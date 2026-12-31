import { z } from "zod"
import { DashboardError } from "../../core/application/dashboards/repository"
import type { Services } from "../../core/compose"
import { RouteError } from "../../core/domain/ai/route"
import { definitionSchema } from "../../core/domain/dashboards/definition.schema"
import { ProblemError } from "../problems"
import { route } from "../route"

const base = "/v1/dashboards"
const path = "/v1/dashboards/{id}"
const params = z.object({ id: z.string().min(1) })
const read = { method: "GET",permission: "dashboard:read",scope: "read",rateClass: "read" } as const
const write = { permission: "dashboard:write",scope: "write",rateClass: "write",idempotency: "optional" } as const
const title = z.string().trim().min(1).max(200)
const summary = z.object({ id: z.string(),title, versionId: z.string(),versionNo: z.number().int() })
const version = summary.extend({ origin: z.string(),definition: definitionSchema })
const view = version.extend({ tiles: z.array(z.looseObject({ id: z.string(),inaccessible: z.boolean().optional(),cropUrl: z.string().optional(),
  sourceUrl: z.string().optional(),citation: z.unknown().optional(),figure: z.unknown().optional() })) })
const genInput = z.strictObject({ prompt: z.string().trim().min(1).max(2000),dryRun: z.boolean().optional(),budgetMicros: z.number().int().nonnegative().optional() })
const estimate = z.object({ ceilingMicros: z.number(),maxCalls: z.number(),maxRounds: z.number(),maxWidgets: z.number() })
const edit = z.strictObject({ title: title.optional(),definition: definitionSchema.optional() }).refine(o => Boolean(o.title ?? o.definition))
const issues = {
  missing: [404,"not_found","Dashboard or version not found"],
  invalid: [422,"invalid_parameter","Invalid dashboard binding"],
  stale: [412,"precondition_failed","Dashboard version has changed"],
  required: [428,"precondition_required","If-Match is required"],
} as const
function service(s: Services) {
  if (!s.dashboards) throw new ProblemError(503,"capability_unavailable","Dashboard storage unavailable")
  return s.dashboards
}
async function output<T>(work: () => Promise<T> | T, status = 200) {
  try {
    const body = await work()
    const headers = body && typeof body === "object" && "versionId" in body ? { ETag: '"' + String(body.versionId) + '"' } : undefined
    return { status,body,headers }
  } catch (e) {
    if (e instanceof DashboardError) {
      const [code,issue,message] = issues[e.reason]
      throw new ProblemError(code,issue,message)
    }
    if (e instanceof RouteError) throw new ProblemError(503,"capability_unavailable",e.message)
    throw e
  }
}
export const dashboardRoutes = [
  route({ ...read,path: base,operationId: "listDashboards", mcp: { name: "list_dashboards",readOnly: true },
    query: z.object({ limit: z.coerce.number().int().positive().max(100).default(24),cursor: z.string().optional() }),
    response: z.object({ data: z.array(summary),page: z.object({ hasMore: z.boolean(),nextCursor: z.string().nullable() }) }),
    handler: c => output(() => service(c.services).list(c.principal,c.query.limit,c.query.cursor)) }),
  route({ ...read,path,params,operationId: "getDashboard",mcp: { name: "get_dashboard",readOnly: true },response: view,
    handler: c => output(() => service(c.services).get(c.principal,c.params.id)) }),
  route({ ...write,method: "POST",path: base,operationId: "createDashboard",audit: "dashboard.create",
    body: z.strictObject({title,definition: definitionSchema}),response: version,
    handler: c => output(() => service(c.services).create(c.principal,c.requestId,c.body),201) }),
  route({ ...write,method: "PATCH",path,params,operationId: "editDashboard",audit: "dashboard.edit",body: edit,response: version,
    handler: c => output(() => service(c.services).edit(c.principal,{...c.body,requestId: c.requestId,id: c.params.id,ifMatch: c.request.headers.get("if-match")})) }),
  route({ ...write,method: "DELETE",path,params,operationId: "deleteDashboard",audit: "dashboard.delete",response: params,
    handler: c => output(() => service(c.services).remove(c.principal,c.params.id,c.requestId)) }),
  route({ ...read,path: "/v1/dashboards/{id}/versions",params,operationId: "listDashboardVersions",
    response: z.object({ data: z.array(z.object({ id: z.string(),versionNo: z.number(),origin: z.string(),createdAt: z.string() })) }),
    handler: c => output(() => service(c.services).versions(c.principal,c.params.id)) }),
  route({ ...write,method: "POST",path: "/v1/dashboards/{id}/versions/{vid}:restore",params: params.extend({ vid: z.string() }),
    operationId: "restoreDashboardVersion",audit: "dashboard.restore",response: version,
    handler: c => output(() => service(c.services).edit(c.principal,{requestId: c.requestId,id: c.params.id,restore: c.params.vid})) }),
  route({ ...write,method: "POST",path: "/v1/dashboards:generate",operationId: "generateDashboard",audit: "dashboard.generate",
    idempotency: "required",body: genInput,response: z.union([z.object({ jobId: z.string() }),estimate]),
    dryRunHandler: c => output(() => service(c.services).preview(c.principal,c.body.budgetMicros)),
    handler: c => output(() => service(c.services).start(c.principal,c.body,c.requestId),202) }),
]
