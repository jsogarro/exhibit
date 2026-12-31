import { expect, it, vi, type TestContext } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { modelOutcome } from "../stage2/helpers"
import { dashboardHarness } from "./helpers"
import { generate, plan } from "./generation"

async function checkCap(ctx: TestContext, cap: string) {
  const transport = createFakeGatewayTransport(req => {
    if (cap === "model_calls" && req.hopIndex === 0) return modelOutcome({ invalid: true })
    return modelOutcome(plan(cap === "widgets" ? 13 : 1, "more"))
  })
  const h = await dashboardHarness(ctx, { overrides: { gatewayTransport: transport } })
  const result = await generate(h, cap === "budget" ? 1 : undefined)
  expect(result.capReached).toBe(cap)
  const rows = h.writer.readOnly(db => db.prepare("select id from usage_ledger where workspace_id=? and job_id=?").all(h.principal.workspaceId,result.jobId))
  expect(rows).toHaveLength(transport.requests.length)
  if (cap === "model_calls") {
    expect(rows).toHaveLength(8)
    expect(transport.requests.some(r => r.hopIndex === 1)).toBe(true)
  }
  if (cap === "retrieval_rounds") expect(result.rounds).toBe(5)
  if (cap === "widgets") expect(transport.requests.map(r => r.task)).toEqual(["dashboard.plan"])
  if (cap === "budget") expect(rows).toHaveLength(0)
}

it("AC-76: generation stops at 8 model calls, 12 widgets, 5 retrieval rounds and the job budget", async ctx => {
  for (const cap of ["model_calls", "widgets", "retrieval_rounds", "budget"]) await checkCap(ctx,cap)
})

it("AC-76: dryRun returns the ceiling and spends nothing", async ctx => {
  const h = await dashboardHarness(ctx)
  const tx = vi.spyOn(h.writer, "unitOfWork")
  const count = () => h.writer.readOnly(db => ["usage_ledger","audit_event","job","usage_reservation"].map(t => db.prepare("select count(*) as n from " + t).get()))
  const before = count()
  const r = await h.call("POST", "/v1/dashboards:generate", { prompt: "Revenue", dryRun: true })
  expect(r.status).toBe(200)
  expect((await r.json() as { ceilingMicros: number }).ceilingMicros).toBeGreaterThan(0)
  expect(count()).toEqual(before)
  expect(tx).not.toHaveBeenCalled()
})
