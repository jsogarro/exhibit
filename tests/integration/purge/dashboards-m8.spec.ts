import { expect, it } from "vitest"
import { dashboardHarness, seedItem, tile } from "../dashboards/helpers"

it("AC-36@M8: a dashboard tile citing the canary renders inaccessible after purge and the canary scan of dashboard rows is clean", async ctx => {
  const h = await dashboardHarness(ctx)
  const canary = "Edition-CANARY-17"
  const { doc, itemId } = await seedItem(h, "chart", canary)
  const first = await h.create([tile(itemId)])
  expect(JSON.stringify((await h.get(first.id)).view.tiles)).toContain(canary)
  await h.container.services.deletion?.purgeDocument({ workspaceId: h.principal.workspaceId, documentId: doc, ownerId: "w17-purge", deletedBy: h.principal.userId })
  expect((await h.get(first.id)).view.tiles).toEqual([{ id: "first", inaccessible: true }])
  for (const table of ["dashboard", "dashboard_version", "dashboard_tile"]) {
    expect(JSON.stringify(h.writer.readOnly(db => db.prepare("select * from " + table).all()))).not.toContain(canary)
  }
})
