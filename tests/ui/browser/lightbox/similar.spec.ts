import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-30: More like this lists up to 6 similarTo items and never the open item", async ({ page, gallery, lightbox }) => {
  const request = page.waitForRequest(req => req.url().endsWith("/v1/search") && !!(req.postDataJSON() as { similarTo?: string } | null)?.similarTo)
  await lightbox()
  expect((await request).postDataJSON()).toMatchObject({ limit: 6, similarTo: "version-chart" })
  const details = page.getByRole("button", { name: "Details", exact: true })
  if (await details.isVisible()) await details.click()
  const region = page.getByRole("region", { name: "More like this" })
  await expect(region.getByRole("link")).toHaveCount(6)
  await expect(region.getByRole("link", { name: "Related chart", exact: true })).toHaveCount(0)
  await gallery.clean("L1")
})
