import { expect, test } from "../../fixtures/results/gallery"

test("results: skip to results focuses the single tab stop and other routes skip to content", async ({ page, gallery }) => {
  await gallery.open("?q=household+debt")
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  await page.keyboard.press("Tab")
  await expect(page.getByRole("link", { name: "Skip to results" })).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(page.locator('[role="gridcell"][tabindex="0"]')).toBeFocused()
  await gallery.clean("R1")
  await page.goto(new URL("/settings/appearance", page.url()).href)
  await expect(page.getByRole("link", { name: "Skip to content" })).toHaveAttribute("href", "#main")
  await gallery.clean("settings-appearance")
})
