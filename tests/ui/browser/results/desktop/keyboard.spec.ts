import { expect, test } from "../../../fixtures/results/gallery"

test("UI-20: four-column grid navigation, accessible names and card instructions", async ({ gallery, page }) => {
  await gallery.open()
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  const box = page.getByRole("combobox").first()
  await box.fill("household debt")
  await box.press("Enter")
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await expect(page.getByRole("grid")).toHaveAttribute("data-columns", "4")
  await box.press("ArrowDown")
  const cards = page.getByRole("gridcell")
  await expect(cards.first()).toBeFocused()
  await expect(cards.first()).toHaveAccessibleName(/^Household debt .+Fed FSR · (Nov|May) 20\d\d · p\. \d+$/)
  await expect(cards.first()).toHaveAccessibleDescription("Enter to open, Space to collect")
  for (const [key, index] of [["End", 3], ["ArrowRight", 4], ["ArrowDown", 8], ["End", 11], ["Home", 8], ["Control+End", 23]] as const) {
    await page.keyboard.press(key)
    await expect(cards.nth(index)).toBeFocused()
  }
  const card = await cards.last().boundingBox()
  const header = await page.getByRole("banner").boundingBox()
  expect(card?.y).toBeGreaterThanOrEqual((header?.y ?? 0) + (header?.height ?? 0))
  await page.keyboard.press("Escape")
  await expect(box).toBeFocused()
  await gallery.clean("R1")
})
