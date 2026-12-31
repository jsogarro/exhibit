import { expect, test } from "../../fixtures/lightbox/browser"
import { focusRing } from "../../harness/clean-state"
test("UI-4: keyboard only: / , type, arrows, Enter, C, L, Esc each succeed with a ≥ 2 px focus outline at every step and focus returns to the same card", async ({ page, context, gallery, lightbox }) => {
  expect(lightbox).toBeDefined()
  await context.grantPermissions(["clipboard-write", "clipboard-read"])
  await gallery.open()
  await page.getByRole("gridcell").first().waitFor()
  const ring = async () => { expect((await focusRing(page)).outlineWidthPx).toBeGreaterThanOrEqual(2) }
  await page.keyboard.press("/")
  const input = page.getByRole("combobox").first()
  await expect(input).toBeFocused()
  await ring()
  await input.pressSequentially("household debt")
  await input.press("Enter")
  await expect(page.getByTestId("result-count")).toContainText("30")
  await input.press("ArrowDown")
  await ring()
  await page.keyboard.press("ArrowRight")
  const card = page.getByRole("gridcell").nth(1)
  await expect(card).toBeFocused()
  await ring()
  await page.keyboard.press("Enter")
  await expect(page.locator("dialog:modal")).toBeVisible()
  await expect(page.locator("[data-zoom-stage]")).toBeVisible()
  for (const key of ["c", "l"]) {
    await ring()
    await page.keyboard.press(key)
    await expect(page.getByRole("dialog").getByText(/Copied/i).first()).toBeVisible()
  }
  await gallery.clean("L1")
  await page.keyboard.press("Escape")
  await expect(card).toBeFocused()
  await ring()
})
