import { expect } from "vitest"
import { drainWorkerJobs } from "../ingest/helpers"
import type { Harness, View } from "./helpers"

export const plan = (requestedWidgets = 1, nextQuery: string | null = null) => ({ query: "Edition", requestedWidgets, nextQuery })
export async function generate(h: Harness, budgetMicros?: number) {
  const response = await h.call("POST", "/v1/dashboards:generate", { prompt: "Compare editions", budgetMicros })
  expect(response.status).toBe(202)
  const { jobId } = await response.json() as { jobId: string }
  await drainWorkerJobs(h.container)
  const job = h.writer.readOnly(db => db.prepare("select state,result_json,error_json from job where workspace_id=? and id=?").get(h.principal.workspaceId,jobId)) as {
    state: string; result_json: string; error_json: string | null
  }
  expect(job.state, job.error_json ?? jobId).toBe("succeeded")
  return { jobId, ...JSON.parse(job.result_json) as { dashboardId: string; capReached?: string; coverageNote?: string; rounds: number } }
}
export async function indexItem(h: Harness, version: Parameters<NonNullable<Harness["container"]["services"]["index"]>["indexKeywordForVersion"]>[1]) {
  const scope = { workspaceId: h.principal.workspaceId, actor: { kind: "user" as const, userId: h.principal.userId }, requestId: "index" }
  await h.container.services.index?.indexKeywordForVersion(scope, version)
}
export const widgetIds = (view: View) => view.definition.widgets.map(w => w.itemId)
