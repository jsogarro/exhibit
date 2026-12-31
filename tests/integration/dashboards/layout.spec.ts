import { expect, it } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { placement } from "../../../core/domain/dashboards/layout"
import { modelOutcome } from "../stage2/helpers"
import { dashboardHarness, seedItem } from "./helpers"
import { indexItem, plan } from "./generation"

it("expands the plan's grid preset in code and rejects model-supplied coordinates", async ctx => {
  const ids: string[] = []
  const transport = createFakeGatewayTransport(r => modelOutcome(r.task === "dashboard.plan"
    ? { ...plan(3), preset: "grid-3" }
    : { widgets: ids.map((itemId,i) => ({ id: "w"+String(i),kind: "chart",itemId,...(i===2 ? { x: 9 } : {}) })) }))
  const h = await dashboardHarness(ctx,{ overrides: { gatewayTransport: transport } })
  for (const title of ["Edition one","Edition two","Edition three"]) {
    const item = await seedItem(h,"chart",title)
    ids.push(item.itemId)
    await indexItem(h,item.dv)
  }
  const dashboards = h.container.services.dashboards
  if (!dashboards) throw new Error("Missing dashboard service")
  const { jobId } = await dashboards.start(h.principal,{prompt:"Edition"},"grid-test")
  const result = await dashboards.run({jobId,workspaceId:h.principal.workspaceId,signal:new AbortController().signal},{prompt:"Edition",owner:h.principal})
  const binding = transport.requests.find(r => r.task === "dashboard.bind")?.payload
  if (binding?.kind !== "chat") throw new Error("Missing binding prompt")
  const body = binding.messages[1].content
  if (typeof body !== "string") throw new Error("Expected text binding prompt")
  const [instructions,evidence] = body.split("<data>")
  expect(instructions).not.toContain("Edition three")
  expect(evidence).toContain("Edition three")
  const job = await h.container.services.jobs.get(h.principal,jobId)
  expect(job?.progress).toMatchObject({ dashboardId: result.dashboardId, coverageNote: result.coverageNote })
  const { view } = await h.get(result.dashboardId)
  expect(view.definition).toMatchObject({ coverageNote: "Covered 2 of 3 requested widgets." })
  expect(view.definition.widgets.map(w => [w.id,w.x,w.y,w.w])).toEqual([["w0",0,0,4],["w1",4,0,4]])
})

it("places the KPI across the top and wraps subsequent tiles into two columns", () => {
  const positions = [0, 1, 2, 3].map(index => placement("kpi-top", index))
  expect(positions).toEqual([
    { x: 0, y: 0, w: 12, h: 2 },
    { x: 0, y: 2, w: 6, h: 3 },
    { x: 6, y: 2, w: 6, h: 3 },
    { x: 0, y: 5, w: 6, h: 3 },
  ])
})
