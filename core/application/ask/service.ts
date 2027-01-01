import type { RouteRequest } from "../../domain/ai/route"
import type { AppConfig } from "../../config/schema"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { Gateway } from "../ports/gateway"
import { createAskStore, type AskInput, type AskJob, type AskStorage, type StartOptions } from "./store"
import { runAsk } from "./run"
import type { ModelDeps } from "./model"
import type { RetrievalDeps } from "./evidence"

export interface AskDeps extends AskStorage {
  config: AppConfig
  gateway: Gateway
}

export function createAskService(deps: AskDeps, runtime: () => ModelDeps & RetrievalDeps) {
  const store = createAskStore(deps)
  const watchers = new Map<string,{count:number;timer?:ReturnType<typeof setTimeout>}>()
  return {
    ...store,
    watch(p: Principal, id: string) {
      const job = store.streamJob(p,id)
      if (!job) return null
      const key = `${toWorkspaceScope(p,"sse").workspaceId}/${id}`
      const state = watchers.get(key) ?? {count:0}
      clearTimeout(state.timer)
      state.count++
      watchers.set(key,state)
      return { jobId:job.id, close() {
        if (--state.count !== 0) return
        const ask = store.get(p,id)
        if (job.streaming && ask && (ask.state === "queued" || ask.state === "running")) {
          state.timer = setTimeout(() => {
            watchers.delete(key)
            void store.cancelDisconnected(p,id)
          },10_000)
          state.timer.unref()
        } else watchers.delete(key)
      } }
    },
    close() { for (const state of watchers.values()) clearTimeout(state.timer); watchers.clear() },
    run: (ctx: Parameters<typeof runAsk>[1], job: AskJob) => runAsk(runtime(),ctx,job),
    start(p: Principal, input: AskInput, options: StartOptions) {
      const { workspaceId } = toWorkspaceScope(p, options.requestId)
      const req: RouteRequest = { workspaceId, task: "answer.plan", inputs: {},
        constraints: { privacy: deps.config.CS_PRIVACY_LEVEL, maxCostUsd: Number.MAX_VALUE }, jobId: null }
      const plan = deps.gateway.route(req)
      deps.gateway.route({ ...req, task: "answer.write" })
      return store.start(p, input, { ...options, budgetMicros: options.budgetMicros ?? null, tableVersion: plan.tableVersion })
    },
  }
}

export type AskService = ReturnType<typeof createAskService>
