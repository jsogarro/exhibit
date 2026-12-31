import { expect, it } from "vitest"
import { canonicalChartToRedraw } from "../../../core/domain/charts/helpers"
import { dashboardHarness, seedItem, tile } from "../../integration/dashboards/helpers"

it("AC-75: switching a tile's display is a builder edit that creates a new dashboard_version; a tile's figure equals the item's redraw for the same data", async ctx => {
  const h = await dashboardHarness(ctx)
  const { itemId, item } = await seedItem(h)
  const chart = tile(itemId)
  const first = await h.create([chart])
  const { view, etag } = await h.get(first.id)
  const expected = canonicalChartToRedraw(item, { cropUrl: view.tiles[0].cropUrl }).redraw
  expect(expected).not.toBeNull()
  expect(view.tiles[0].figure).toEqual(expected)
  expect((await h.patch("/v1/dashboards/" + first.id, { definition: { widgets: [{ ...chart, display: "crop" }] } }, etag)).status).toBe(200)
  expect((await h.get(first.id)).view).toMatchObject({ versionNo: 2, origin: "user_edit", definition: { widgets: [{ display: "crop" }] } })
})

it("redraws the selected chart series and rejects an edit naming an absent series", async ctx => {
  const h = await dashboardHarness(ctx)
  const item = await seedItem(h)
  const widget = { ...tile(item.itemId), input: { seriesRefs: ["Policy Rate"] } }
  const dashboard = await h.create([widget])
  const { view, etag } = await h.get(dashboard.id)
  expect(view.tiles[0].figure).toMatchObject({ data: [{ name: "Policy Rate" }] })
  const invalid = { ...widget, input: { seriesRefs: ["Missing"] } }
  const response = await h.patch("/v1/dashboards/" + dashboard.id, { definition: { widgets: [invalid] } }, etag)
  expect(response.status).toBe(422)
  expect((await h.get(dashboard.id)).view.versionId).toBe(dashboard.versionId)
})
