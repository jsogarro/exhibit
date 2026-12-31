import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-24: keys and buttons alone reach 400 % and fit; arrows pan when the stage is focused; no drag events used", async ({ page, lightbox, gallery }) => {
  await lightbox()
  const stage = page.locator("[data-zoom-stage]")
  await stage.focus()
  for (let n = 0; n < 12; n++) await page.keyboard.press("+")
  await expect(stage).toHaveAttribute("data-zoom-percent", "400")
  await page.keyboard.press("ArrowRight")
  await expect.poll(() => stage.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
  await page.keyboard.press("0")
  await expect(stage).toHaveAttribute("data-zoom-percent", "100")
  for (let n = 0; n < 12; n++) await page.getByRole("button", { name: "Zoom in", exact: true }).click()
  await expect(stage).toHaveAttribute("data-zoom-percent", "400")
  await page.getByRole("button", { name: "Reset", exact: true }).click()
  await expect(stage).toHaveAttribute("data-zoom-percent", "100")
  await gallery.clean("L1")
})
