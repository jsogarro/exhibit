import { expect, test } from "../../fixtures/results/gallery"

test("@narrow-only results: two-column grid follows horizontal and vertical arrow keys", async ({ gallery, page }) => {
  await gallery.open("?q=household+debt")
  await expect(page.getByRole("grid")).toHaveAttribute("data-columns", "2")
  const cards = page.getByRole("gridcell")
  await cards.first().focus()
  for (const [key, index] of [["ArrowRight", 1], ["ArrowLeft", 0], ["ArrowDown", 2]] as const) {
    await page.keyboard.press(key)
    await expect(cards.nth(index)).toBeFocused()
  }
  await gallery.clean("R1")
})
