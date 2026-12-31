import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-5: with single-key shortcuts off, / ? and G L do nothing; with them on none fires in a text field; grid and lightbox keys work in both settings", async ({ page, gallery, lightbox }) => {
  expect(lightbox).toBeDefined()
  for (const pref of ["Off", "On"]) {
    await gallery.open()
    await page.goto(new URL("/settings/appearance", page.url()).href)
    await expect(page).toHaveTitle(/Appearance/)
    const prior = pref === "Off" ? "On" : "Off"
    await expect(page.getByRole("radio", { name: prior, exact: true })).toBeChecked()
    await page.getByRole("radio", { name: pref, exact: true }).check()
    await expect(page.getByRole("radio", { name: pref, exact: true })).toBeChecked()
    await gallery.open()
    const card = page.getByRole("gridcell").first()
    await card.focus()
    if (pref === "Off") {
      for (const key of ["/", "?", "g", "l"]) await page.keyboard.press(key)
      await expect(card).toBeFocused()
      await expect(page.getByRole("dialog")).toHaveCount(0)
    } else {
      await page.keyboard.press("/")
      const input = page.getByRole("combobox").first()
      await expect(input).toBeFocused()
      await input.pressSequentially("/?gl")
      await expect(input).toHaveValue("/?gl")
      await gallery.open()
    }
    await card.press("Enter")
    await expect(page.getByRole("dialog")).toBeVisible()
    await expect(page.getByTestId("loading-item")).toHaveCount(0)
    await expect(page.locator("[data-zoom-stage]")).toBeVisible()
    await page.keyboard.press("p")
    await expect(page.getByRole("radio", { name: "On page" })).toBeChecked()
    await gallery.clean("L3")
  }
})
