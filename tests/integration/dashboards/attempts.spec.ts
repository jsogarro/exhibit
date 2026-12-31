import { expect, it } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { modelOutcome } from "../stage2/helpers"
import { dashboardHarness } from "./helpers"
import { plan } from "./generation"

it("keeps a retry and a fallback within the remaining job budget and call allowance", async ctx => {
  const fake = createFakeGatewayTransport((req, attempt) => {
    if (attempt === 0) return { kind: "error", message: "Temporary failure",status: 503 }
    if (req.hopIndex === 0) return modelOutcome({ invalid: true },{costUsd: 0.1})
    return modelOutcome(plan(),{costUsd: 0.1})
  })
  const h = await dashboardHarness(ctx,{ overrides: { gatewayTransport: fake } })
  const service = h.container.services.dashboards
  if (!service) throw new Error("Missing dashboard service")
  const { jobId } = await service.start(h.principal,{prompt:"Compare editions",budgetMicros: 100_000},"retry-budget")
  const result = await service.run({jobId,workspaceId:h.principal.workspaceId,signal:new AbortController().signal},{prompt:"Compare editions",owner:h.principal})
  expect(result.capReached).toBe("budget")
  const rows = h.writer.readOnly(db => db.prepare("select cost_micros from usage_ledger where workspace_id=? and job_id=?").all(h.principal.workspaceId,jobId)) as {cost_micros: number}[]
  expect(rows).toHaveLength(fake.requests.length)
  expect(rows.reduce((sum,r) => sum+r.cost_micros,0)).toBeLessThanOrEqual(100_000)
  expect(fake.requests.some(r => r.hopIndex === 1)).toBe(false)
})

it("counts all proposed bindings before discarding widgets without evidence", async ctx => {
  const fake = createFakeGatewayTransport(req => modelOutcome(req.task === "dashboard.plan"
    ? plan(1) : { widgets: Array.from({length:13},(_,i) => ({ id: String(i),kind: "chart",itemId: "unknown" })) }))
  const h = await dashboardHarness(ctx,{ overrides: { gatewayTransport: fake } })
  const service = h.container.services.dashboards
  if (!service) throw new Error("Missing dashboard service")
  const prompt = "Find editions"
  const {jobId} = await service.start(h.principal,{prompt},"bind-limit")
  const result = await service.run({jobId,workspaceId:h.principal.workspaceId,signal:new AbortController().signal},{prompt,owner:h.principal})
  expect(result.capReached).toBe("widgets")
  expect((await h.get(result.dashboardId)).view.tiles).toEqual([])
})

it("distinguishes cancellation, an expired time limit and a mismatched job workspace before spending", async ctx => {
  const fake = createFakeGatewayTransport(() => modelOutcome(plan()))
  const h = await dashboardHarness(ctx, { overrides: { gatewayTransport: fake } })
  const service = h.container.services.dashboards
  if (!service) throw new Error("Missing dashboard service")
  const job = { prompt: "Compare rates", owner: h.principal }
  const { jobId } = await service.start(h.principal, job, "abort-generation")
  const context = { workspaceId: h.principal.workspaceId, jobId, signal: new AbortController().signal }
  await expect(service.run({ ...context, workspaceId: h.container.idGen.next("ws") }, job)).rejects.toMatchObject({ reason: "invalid" })
  const cancelled = new DOMException("Dashboard cancelled", "AbortError")
  await expect(service.run({ ...context, signal: AbortSignal.abort(cancelled) }, job)).rejects.toBe(cancelled)
  expect(service.list(h.principal, 10).data).toEqual([])
  const timeout = AbortSignal.abort(new DOMException("Dashboard timed out", "TimeoutError"))
  const summary = await service.run({ ...context, signal: timeout }, job)
  expect(summary).toMatchObject({ capReached: "wall_clock", rounds: 0 })
  expect((await h.get(summary.dashboardId)).view.tiles).toEqual([])
  expect(fake.requests).toHaveLength(0)
})
