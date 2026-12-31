import { expect, it } from "vitest"
import { dashboardHarness } from "./helpers"

it("AC-48@M8: dashboard PATCH with a stale If-Match is 412 and without one 428", async ctx => {
  const h = await dashboardHarness(ctx)
  const first = await h.create()
  const patch = (tag?: string) => h.patch("/v1/dashboards/" + first.id, { definition: first.definition }, tag)
  expect((await patch()).status).toBe(428)
  expect((await patch('"old"')).status).toBe(412)
  expect((await h.get(first.id)).view.versionNo).toBe(1)
})
