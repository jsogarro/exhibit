import { expect, it } from "vitest"
import { similarItems, similarRequest } from "../../../../ui/lightbox/MoreLikeThis"

it("more like this: the similarTo request excludes the open item and asks for 6", () => {
  expect(similarRequest("itv_open")).toMatchObject({ similarTo: "itv_open", limit: 6 })
  const hits = ["open", "a", "b", "c", "d", "e", "f", "g"].map(itemId => ({ itemId, title: itemId }))
  expect(similarItems(hits, "open")).toEqual(hits.slice(1, 7))
})
