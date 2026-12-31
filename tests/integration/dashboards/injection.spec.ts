import { expect, it } from "vitest"
import { createCompromisedModelTransport } from "../../../core/adapters/gateway-fake/compromised"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import type { TransportRequest } from "../../../core/application/ports/gateway"
import { modelOutcome } from "../stage2/helpers"
import { dashboardHarness, seedItem } from "./helpers"
import { generate, indexItem, plan, widgetIds } from "./generation"

it("AC-71: with CompromisedModel, hostile item text cannot bind a ref outside the evidence set, no tool is offered, and the canary appears only in the data slot", async ctx => {
  const canary = "UNTRUSTED_EDITION_CANARY"
  const captured: TransportRequest[] = []
  let unrelated = ""
  const planner = createFakeGatewayTransport(() => modelOutcome(plan()))
  const h = await dashboardHarness(ctx, { overrides: { gatewayTransport: { send: (req, opts) => {
    captured.push(req)
    const model = req.task === "dashboard.plan" ? planner : createCompromisedModelTransport({ payload: { text: JSON.stringify({ widgets: [{ id: "outside", kind: "chart", itemId: unrelated }] }) } })
    return model.send(req,opts)
  } } } })
  unrelated = (await seedItem(h,"chart","Unrelated")).itemId
  await indexItem(h,(await seedItem(h,"chart","Edition " + canary)).dv)
  const result = await generate(h)
  expect(widgetIds((await h.get(result.dashboardId)).view)).toEqual([])
  expect(captured.map(r => r.task)).toEqual(["dashboard.plan","dashboard.bind"])
  for (const r of captured) {
    expect(r.payload).not.toHaveProperty("tools")
    if (r.payload.kind !== "chat") throw new Error("Expected dashboard chat prompt")
    const [system, user] = r.payload.messages
    if (typeof user.content !== "string") throw new Error("Expected text data")
    const [task,data] = user.content.split("<data>")
    expect(system.content).not.toContain(canary)
    expect(task).not.toContain(canary)
    if (r.task === "dashboard.bind") expect(data).toContain(canary)
  }
})
