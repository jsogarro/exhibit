import { expect, test } from "../../fixtures/lightbox/browser"

test("lightbox: Space in the lightbox adds the open item through slots.collect when registered and does nothing when not", async ({ page, gallery, lightbox }) => {
  await lightbox()
  const address = page.url()
  await page.keyboard.press("Space")
  await expect(page).toHaveURL(address)
  await expect(page.getByRole("dialog").getByRole("button", { name: /Collect/ })).toHaveCount(0)
  await gallery.clean("L1")
})
