import { expect, it } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { modelOutcome } from "../stage2/helpers"
import { dashboardHarness, seedItem } from "./helpers"
import { generate, indexItem, plan, widgetIds } from "./generation"

it("AC-76: asking for four editions when three exist yields three widgets and a coverage note", async ctx => {
  const ids: string[] = []
  const transport = createFakeGatewayTransport(r => modelOutcome(r.task === "dashboard.plan" ? plan(4) : { widgets: ids.map((id,i) => ({ id: "w" + String(i), kind: "chart", itemId: id })) }))
  const h = await dashboardHarness(ctx, { overrides: { gatewayTransport: transport } })
  for (const title of ["Edition January", "Edition February", "Edition March"]) {
    const item = await seedItem(h,"chart",title)
    ids.push(item.itemId)
    await indexItem(h,item.dv)
  }
  const result = await generate(h)
  expect(widgetIds((await h.get(result.dashboardId)).view)).toEqual(ids)
  expect(result.coverageNote).toMatch(/3.*4/)
})
