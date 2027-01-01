import { z } from "zod"
import { LinkedAskDeleteConflictError } from "../../core/application/ask/store"
import { RouteError } from "../../core/domain/ai/route"
import { RefSchema } from "../../core/domain/answer/draft.schema"
import type { Services } from "../../core/compose"
import { ProblemError } from "../problems"
import { route } from "../route"
import { principalActorId, toWorkspaceScope, type Principal } from "../../core/application/local/principal"
import type { SseHub } from "../../core/application/local/sse-hub"
import { createJobSseResponse } from "../sse"

const sentence = z.object({
  id: z.string(), text: z.string().nullable(), refs: z.array(RefSchema), estimated: z.boolean(), inTrash: z.literal(true).optional(),
})
const answer = z.object({
  askId: z.string(), sentences: z.array(sentence), state: z.enum(["answered", "partial", "abstained"]),
  withheld: z.object({ count: z.number().int(), byReason: z.object({
    no_evidence: z.number().int(), ambiguous_binding: z.number().int(), mismatch: z.number().int(),
    source_deleted: z.number().int(), ineligible_estimate: z.number().int(),
  }) }),
  coverage: z.object({ requested: z.array(z.string()), found: z.array(z.string()), missing: z.array(z.string()),
    inaccessible: z.number().int(), excludedSuspect: z.array(z.string()) }),
  capReached: z.enum(["model_calls", "retrieval_rounds", "retries", "wall_clock", "budget"]).optional(),
})
const entry = z.object({ id: z.string(), state: z.string(), createdAt: z.string(), answer: answer.nullable() })
const params = z.object({ id: z.string().min(1) })
const absent = () => new ProblemError(404, "not_found", "Ask not found")
function askService(services: Services) {
  if (!services.asks) throw new ProblemError(503, "capability_unavailable", "Ask storage unavailable")
  return services.asks
}

function streamAnswer(ctx: {services:Services; principal:Principal; request:Request; sseHub:SseHub}, id:string) {
  const {services,principal,request,sseHub} = ctx
  const asks = askService(services)
  const watcher = asks.watch(principal,id)
  if (!watcher) throw absent()
  const key = `${toWorkspaceScope(principal,"sse").workspaceId}:${principalActorId(principal)}`
  const hub: SseHub = {...sseHub, tryRegister: (handle,k) => {
    const release = sseHub.tryRegister(handle,k)
    return release ? () => { release(); watcher.close() } : null
  }}
  try {
    const response = createJobSseResponse({ request,sseHub:hub,principalKey:key,
      loadJob:()=>services.jobs.get(principal,watcher.jobId),
      loadEvents:async (seq)=>{
        const view = asks.get(principal,id)
        if (!view) return null
        const events = await services.jobs.events(principal,watcher.jobId,seq)
        return events?.filter((e)=>e.stage.startsWith("ask.")).flatMap((e)=>{
          if (e.stage !== "ask.claim") return [e]
          const { sentenceId } = JSON.parse(e.detailJson) as {sentenceId:string}
          const claim = view.answer?.sentences.find((s)=>s.id === sentenceId)
          return claim ? [{...e,detailJson:JSON.stringify(claim)}] : []
        }) ?? null
      },
    })
    response.headers.set("X-Ask-Id",id)
    return {rawResponse:response}
  } catch(err) {
    watcher.close()
    if (err instanceof Error && "code" in err && err.code === "sse_stream_limit") {
      throw new ProblemError(429,"rate_limited","Concurrent SSE stream limit exceeded")
    }
    throw err
  }
}

export const askEvents = route({
  method:"GET",path:"/v1/asks/{id}/events",operationId:"streamAskEvents",scope:"read",permission:"ask",rateClass:"stream",
  params,response:z.string(),handler:(ctx)=>Promise.resolve(streamAnswer(ctx,ctx.params.id)),
})

export const createAsk = route({
  method: "POST", path: "/v1/asks", operationId: "createAsk", scope: "ask", permission: "ask", rateClass: "ask",
  audit: "ask.create", idempotency: "required", mcp: { name: "ask", readOnly: false },
  body: z.object({ question: z.string().trim().min(1).max(2000), includeSuspect: z.boolean().optional() }).strict(),
  response: z.object({ id: z.string(), state: z.literal("queued") }),
  handler: async (ctx) => {
    const { principal, body, requestId, services, request } = ctx
    try {
      const stream = request.headers.get("accept")?.includes("text/event-stream") === true
      const source = request.headers.has("idempotency-key") ? "api" : "mcp"
      const created = await askService(services).start(principal, body, {requestId,source,stream})
      if (stream) return streamAnswer(ctx,created.id)
      return { status: 202, body: created }
    } catch (err) {
      if (err instanceof RouteError) throw new ProblemError(503, "capability_unavailable", `Ask policy: ${err.message}`)
      throw err
    }
  },
})

export const getAsk = route({
  method: "GET", path: "/v1/asks/{id}", operationId: "getAsk", scope: "read", permission: "ask", rateClass: "read",
  params, response: entry,
  handler: ({ services, principal, params: { id } }) => {
    const result = askService(services).get(principal, id)
    if (!result) throw absent()
    return Promise.resolve({ body: entry.parse(result) })
  },
})

const list = z.object({ data: z.array(entry), page: z.object({ hasMore: z.boolean(), nextCursor: z.string().nullable() }) })
export const listAsks = route({
  method: "GET", path: "/v1/asks", operationId: "listAsks", scope: "read", permission: "ask", rateClass: "read",
  query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(24), cursor: z.string().min(1).optional() }), response: list,
  handler: ({ services, principal, query }) =>
    Promise.resolve({ body: list.parse(askService(services).list(principal, query.limit, query.cursor)) }),
})

export const deleteAsk = route({
  method: "DELETE", path: "/v1/asks/{id}", operationId: "deleteAsk", scope: "write", permission: "ask", rateClass: "write",
  params, audit: "ask.delete", idempotency: "optional", response: z.object({ id: z.string() }),
  handler: async ({ services, principal, params: { id }, requestId }) => {
    try {
      if (!(await askService(services).remove(principal, id, requestId))) throw absent()
      return { body: { id } }
    } catch (err) {
      if (err instanceof LinkedAskDeleteConflictError) {
        throw new ProblemError(409, "conflict", "Conversation-linked asks must be deleted through their conversation")
      }
      throw err
    }
  },
})
