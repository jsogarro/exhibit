import { expect, it } from "vitest"
import { dashboardHarness, seedItem, tile } from "./helpers"

it("AC-75: every tile payload carries the item's cropUrl and citation", async ctx => {
  const h = await dashboardHarness(ctx)
  const { itemId } = await seedItem(h)
  const first = await h.create([tile(itemId)])
  const { view } = await h.get(first.id)
  expect(view.tiles[0].cropUrl).toContain("/v1/items/" + itemId + "/crop")
  expect(view.tiles[0].citation).toEqual(await h.container.services.itemCitation?.getItemCitation(h.principal, itemId))
})
