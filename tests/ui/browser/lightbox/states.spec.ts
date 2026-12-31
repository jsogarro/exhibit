import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-32: a superseded item shows L8 linking to the current item; a trashed item's URL shows L9 and Back works", async ({ page, gallery, lightbox }) => {
  await lightbox("older")
  await expect(page.getByRole("link", { name: /open the current chart/i })).toBeVisible()
  await gallery.clean("L8")
  await page.getByRole("link", { name: /open the current chart/i }).click()
  await expect(page).toHaveURL(/version=itv_current/)
  await expect(page.getByRole("link", { name: /open the current chart/i })).toHaveCount(0)
  await lightbox("gone")
  await expect(page.getByText("This chart is no longer in the library.")).toBeVisible()
  await gallery.clean("L9")
  await page.goBack()
  await expect(page).toHaveURL(/item=older/)
})
