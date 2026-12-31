import { expect, test } from "../../fixtures/lightbox/browser"
import { citation } from "../../fixtures/lightbox/recordings"
test("UI-26: C writes image/png and text/plain equal to /citation and the toast names it; denied clipboard downloads the PNG; L copies a URL that reopens the same item and view", async ({ page, context, gallery, lightbox }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.addInitScript(() => {
    document.addEventListener("focusin", ({ target }) => {
      if (!(target instanceof HTMLElement)) return
      const dialog = target.closest<HTMLElement>("dialog.item-lightbox")
      if (dialog && !dialog.dataset.firstFocus) {
        dialog.dataset.firstFocus = target.matches("[data-lightbox-body], [data-zoom-stage]") ? "stage or body" : target.tagName
      }
    })
  })
  await lightbox()
  await expect(page.getByRole("dialog")).toHaveAttribute("data-first-focus", "stage or body")
  await expect(page.locator("[data-lightbox-body]")).toBeFocused()
  await page.keyboard.press("c")
  const toast = page.getByRole("dialog").getByTestId("toast-card").getByText("Copied image with citation: " + citation, { exact: true })
  await expect(toast).toBeVisible()
  expect(await toast.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  })).toBe(true)
  const result = await page.evaluate(async () => {
    const [entry] = await navigator.clipboard.read()
    return { types: entry.types, text: await (await entry.getType("text/plain")).text(), html: await (await entry.getType("text/html")).text() }
  })
  expect(result.types).toContain("image/png")
  expect(result.text).toBe(citation)
  expect(result.html).toContain("data:image/png")
  expect(result.html).toContain("&lt;img")
  await page.keyboard.press("l")
  const link = await page.evaluate(() => navigator.clipboard.readText())
  await page.goto(link)
  await expect(page.locator("[data-zoom-stage]")).toBeVisible()
  await context.clearPermissions()
  await context.grantPermissions([], { origin: new URL(page.url()).origin })
  expect(await page.evaluate(async () => (await navigator.permissions.query({ name: "clipboard-write" as PermissionName })).state)).toBe("denied")
  const download = page.waitForEvent("download")
  await page.keyboard.press("c")
  await download
  await expect(page.getByRole("dialog").getByText(/downloaded the image instead/i).first()).toBeVisible()
  await gallery.clean("L1")
})
