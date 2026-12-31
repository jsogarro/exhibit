import { expect, test } from "../../fixtures/results/gallery"

test("results: Home → type → Enter → Back returns Home", async ({ gallery, page }) => {
  await gallery.open()
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  const home = page.url()
  const box = page.getByRole("combobox").first()
  await box.fill("household debt")
  await box.press("Enter")
  await expect(page.getByTestId("result-count")).toHaveText("30 charts and tables in 5 editions")
  await gallery.clean("R1")
  await page.goBack()
  await expect(page).toHaveURL(home)
  await expect(box).toHaveValue("")
  await expect(page.getByTestId("result-count")).toContainText("60 ")
  await gallery.clean("R1")
})
