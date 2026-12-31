import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-28: Open PDF and O open a new top-level tab at the versioned pdf#page=N; no app page contains iframe, embed or object", async ({ page, context, lightbox, gallery }) => {
  await lightbox()
  await context.route("**/versions/march/pdf", route => route.fulfill({ contentType: "text/plain", body: "PDF navigation" }))
  const link = page.getByRole("link", { name: /Open PDF at p. 3/ })
  const pdfUrl = /\/v1\/documents\/survey\/versions\/march\/pdf#page=3$/
  for (const open of [() => link.click(), async () => {
    await page.locator("[data-zoom-stage]").focus()
    await page.keyboard.press("o")
  }]) {
    const popup = context.waitForEvent("page")
    await open()
    const tab = await popup
    await expect(tab).toHaveURL(pdfUrl)
    await tab.close()
  }
  await expect(page.locator("iframe, embed, object")).toHaveCount(0)
  await gallery.clean("L1")
})
