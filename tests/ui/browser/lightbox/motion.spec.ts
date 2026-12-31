import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-8: under reduced motion the lightbox open/close and the result fade have a 0 s transition; otherwise the lightbox grows from the card rectangle", async ({ page, gallery, lightbox }) => {
  expect(lightbox).toBeDefined()
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.addInitScript(() => {
    const original = document.startViewTransition.bind(document)
    document.startViewTransition = (...args: Parameters<typeof original>) => {
      document.documentElement.dataset.viewTransition = "called"
      return original(...args)
    }
    const animate = Reflect.get(Element.prototype, "animate")
    Element.prototype.animate = function (...args) {
      if (this.matches(".item-lightbox")) document.documentElement.dataset.dialogFrames = JSON.stringify(args[0])
      return animate.apply(this, args)
    }
  })
  await gallery.open()
  const card = page.getByRole("gridcell").first()
  await card.press("Enter")
  await expect(page.getByRole("dialog")).toBeVisible()
  expect(await page.getByRole("dialog").evaluate(el => getComputedStyle(el).transitionDuration)).toBe("0s")
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  await gallery.clean("L1")
  await page.keyboard.press("Escape")
  await expect(card).toBeFocused()
  expect(await page.locator("html").getAttribute("data-view-transition")).toBeNull()
  expect(await page.locator("html").getAttribute("data-dialog-frames")).toBeNull()
  expect(await card.evaluate(el => getComputedStyle(el).transitionDuration)).toBe("0s")
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await card.press("Enter")
  await expect(page.locator("html")).toHaveAttribute("data-dialog-frames", /translate\(.*scale\(/)
  await page.keyboard.press("Escape")
  await expect(card).toBeFocused()
})
