import { expect, test } from "../../fixtures/results/gallery"
import { RESULTS_FIXTURE } from "../../fixtures/results/seed"

test("UI-13: card and list captions use report metadata and descriptive titles use upright text", async ({ gallery, page }) => {
  await gallery.open("?q=household+debt")
  const cards = page.getByRole("gridcell")
  await expect(cards).toHaveCount(24)
  await page.getByRole("button", { name: "Show more" }).click()
  await expect(cards).toHaveCount(30)
  for (const card of await cards.all()) await expect(card).toHaveAccessibleName(/^Household debt .+ Fed FSR · (May|Nov) 20\d\d · p\. [1-6]$/)
  await expect(page.getByText(RESULTS_FIXTURE.unprintedTitle, { exact: true })).toHaveCSS("font-style", "normal")
  await expect(page.getByRole("grid")).not.toContainText(RESULTS_FIXTURE.filenameOnlyLocator)
  await gallery.clean("R1")
  await page.getByRole("radio", { name: "List" }).check()
  await expect(page.getByRole("grid")).toHaveAttribute("data-columns", "1")
  const table = cards.filter({ hasText: RESULTS_FIXTURE.tableTitle })
  await expect(table).not.toContainText("CSV")
  await expect(table.getByRole("img")).toHaveCSS("height", "68px")
  await gallery.clean("R2")
})
