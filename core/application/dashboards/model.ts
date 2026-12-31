import { readFileSync } from "node:fs"
import * as path from "node:path"
import { z } from "zod"
import type { AppConfig } from "../../config/schema"
import type { Hasher, Id } from "../../domain/ids"
import { assertNoTools, buildPrompt, promptText } from "../../domain/security/prompt-slots"
import { untrusted } from "../../domain/security/untrusted"
import { AskCap, type AskCallOptions } from "../ask/attempts"
import { extractChatTextAndFinish } from "../extraction-cache/stage1-model"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { Gateway, UsageMeter } from "../ports/gateway"
import type { Storage } from "./repository"
import type { RouteRequest } from "../../domain/ai/route"

export interface ModelDeps extends Storage {
  config: AppConfig; gateway: Gateway; meter: UsageMeter; hasher: Hasher
}
export interface RunContext {
  principal: Principal; jobId: Id<"job">; signal: AbortSignal; deadline: number; prompt: string
}
export type Step = "plan" | "bind"
function routeRequest(deps: ModelDeps, p: Principal, { step, jobId }: { step: Step; jobId: Id<"job"> | null }) {
  return { workspaceId: toWorkspaceScope(p,"dashboard").workspaceId, jobId, task: `dashboard.${step}` as const,
    inputs: {}, constraints: { privacy: deps.config.CS_PRIVACY_LEVEL, maxCostUsd: Number.MAX_VALUE } }
}

export function preview(deps: ModelDeps, p: Principal, budgetMicros?: number) {
  const costs = (["plan","bind"] as const).map(step => deps.gateway.route(routeRequest(deps,p,{ step, jobId: null })).costCeilingUsd)
  const maxCalls = deps.config.CS_DASHBOARD_MAX_CALLS
  return { ceilingMicros: Math.min(budgetMicros ?? Infinity, Math.ceil(Math.max(...costs)*1e6)*maxCalls),
    maxCalls, maxWidgets: deps.config.CS_DASHBOARD_MAX_WIDGETS, maxRounds: deps.config.CS_DASHBOARD_MAX_ROUNDS }
}

export function assertTime(deps: ModelDeps, ctx: RunContext) {
  if (deps.clock.now().getTime() >= ctx.deadline || ctx.signal.reason instanceof DOMException && ctx.signal.reason.name === "TimeoutError") throw new AskCap("wall_clock")
  ctx.signal.throwIfAborted()
}

function callAllowance(deps: ModelDeps, req: RouteRequest, cost: number) {
  const row = deps.writer.readOnly(db => db.prepare(`select j.budget_micros,j.spent_micros,
    (select count(*) from usage_ledger l where l.workspace_id=j.workspace_id and l.job_id=j.id) as used
    from job j where j.workspace_id=? and j.id=?`).get(req.workspaceId,req.jobId)) as { budget_micros: number; spent_micros: number; used: number }
  const remaining = deps.config.CS_DASHBOARD_MAX_CALLS - row.used
  if (remaining < 1) throw new AskCap("model_calls")
  const affordable = cost > 0 ? Math.floor((row.budget_micros - row.spent_micros) / cost) : remaining
  if (affordable < 1) throw new AskCap("budget")
  return { remainingCalls: Math.min(remaining,affordable), budgetBound: affordable < remaining }
}

export async function modelStep<T>(deps: ModelDeps, ctx: RunContext, input: { step: Step; schema: z.ZodType<T>; evidence: readonly unknown[] }) {
  const { step,schema,evidence } = input
  assertTime(deps,ctx)
  const req = routeRequest(deps,ctx.principal,{ step, jobId: ctx.jobId })
  const dir = deps.config.CS_CONFIG_DIR ?? path.resolve("config")
  const task = promptText(readFileSync(path.join(dir,"prompts","dashboard-" + step + ".md"),"utf8"))
  const prompt = buildPrompt({ system: promptText("Return a dashboard specification using only entitled evidence."),
    task, data: [{ id: "question",text: untrusted(ctx.prompt) },{ id: "evidence",text: untrusted(JSON.stringify(evidence)) }] })
  const jsonSchema = z.toJSONSchema(schema)
  const payload = { ...prompt, promptSha: deps.hasher.sha256(task), schemaSha: deps.hasher.sha256(JSON.stringify(jsonSchema)),
    responseFormat: { type: "json_schema" as const, json_schema: { name: "dashboard_" + step,schema: jsonSchema } } }
  assertNoTools(payload)
  const cost = Math.ceil(deps.gateway.route(req).costCeilingUsd*1e6)
  const allowance = callAllowance(deps,req,cost)
  const held = await deps.meter.reserve(ctx.principal,ctx.jobId,req.task,cost)
  if (!held.ok) throw new AskCap("budget")
  try {
    assertTime(deps,ctx)
    const options: AskCallOptions = { reservation: held.reservation, signal: ctx.signal, source: "job", requestId: ctx.jobId,
      deadlineMs: ctx.deadline-deps.clock.now().getTime(), attemptLimits: { remainingCalls: allowance.remainingCalls,maxRetries: 2 } }
    const { value } = await deps.gateway.call(req,payload,raw => {
      const chat = extractChatTextAndFinish(raw)
      if (!chat.text || chat.blockReason || chat.finishReason !== "STOP") throw new Error("Incomplete dashboard response")
      return schema.parse(JSON.parse(chat.text))
    },options)
    assertTime(deps,ctx)
    return value
  } catch (error) {
    await deps.meter.release(held.reservation)
    assertTime(deps,ctx)
    if (allowance.budgetBound && error instanceof AskCap && error.cap === "model_calls") throw new AskCap("budget")
    throw error
  }
}
