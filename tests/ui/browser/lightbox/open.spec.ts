import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-21: Enter opens and pushes item; Back closes; a direct URL opens over its results; Esc returns focus to the card; dialog is modal and traps Tab; J/K replace item and Back still closes", async ({ page, gallery, lightbox }) => {
  await gallery.open("?q=household+debt")
  const card = page.getByRole("gridcell").first()
  await card.focus()
  const length = await page.evaluate(() => history.length)
  await card.press("Enter")
  const dialog = page.locator("dialog:modal")
  await expect(dialog).toHaveAttribute("aria-modal", "true")
  expect(await page.evaluate(() => history.length)).toBe(length + 1)
  await expect(page.locator("[data-zoom-stage]")).toBeVisible()
  const stage = page.locator("[data-zoom-stage]")
  await stage.focus()
  const first = page.url()
  await page.keyboard.press("k")
  expect(page.url()).toBe(first)
  await page.keyboard.press("j")
  await expect(page).not.toHaveURL(first)
  expect(await page.evaluate(() => history.length)).toBe(length + 1)
  await page.keyboard.press("k")
  await expect(page).toHaveURL(first)
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press("Tab")
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true)
  }
  await gallery.clean("L1")
  await page.goBack()
  await expect(dialog).toHaveCount(0)
  await expect(card).toBeFocused()
  await card.press("Enter")
  await page.keyboard.press("Escape")
  await expect(card).toBeFocused()
  await lightbox()
  expect(await page.evaluate(() => (history.state as { lightboxOpenedBy: string }).lightboxOpenedBy)).toBe("url")
  await expect(dialog.getByText(/Result \d+ of/)).toHaveCount(0)
  await dialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(page).not.toHaveURL(/item=/)
})

test("lightbox: Tab and Shift+Tab remain contained inside dialog during k/j item transitions under fetch latency", async ({ page, gallery, lightbox }) => {
  expect(lightbox).toBeDefined()
  await gallery.open("?q=household+debt")
  const card = page.getByRole("gridcell").first()
  await card.focus()
  await card.press("Enter")
  const dialog = page.locator("dialog:modal")
  await expect(page.locator("[data-zoom-stage]")).toBeVisible()

  let delayNext = true
  await page.route(/\/v1\/items\/[^/?]+(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    if (delayNext && url.pathname.split("/").length === 4) {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    await route.fallback()
  })

  await page.locator("[data-zoom-stage]").focus()
  await page.keyboard.press("j")
  await expect(page.getByTestId("loading-item")).toBeVisible()
  await expect(page.locator("[data-lightbox-body]")).toBeFocused()

  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab")
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  }
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Shift+Tab")
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  }

  await expect(page.locator("[data-zoom-stage]")).toBeVisible()
  await page.locator("[data-zoom-stage]").focus()
  await page.keyboard.press("k")
  await expect(page.getByTestId("loading-item")).toBeVisible()
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab")
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  }

  delayNext = false
  await expect(page.locator("[data-zoom-stage]")).toBeVisible()
  await gallery.clean("L1")
})
