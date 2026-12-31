import { expect, test } from "../../fixtures/lightbox/browser"

test("UI-27: MVP hides structured CSV and TSV exports even on tables with cells while keeping Open PDF primary and Copy image + citation available", async ({ page, gallery, lightbox }) => {
  await lightbox("cells")
  await expect(page.getByRole("link", { name: /^(CSV|TSV)$/ })).toHaveCount(0)
  await expect(page.getByRole("link", { name: /Open PDF/ })).toBeVisible()
  await expect(page.getByRole("button", { name: "Copy image + citation" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible()
  await gallery.clean("L6")
  await lightbox("empty")
  await expect(page.getByRole("link", { name: /^(CSV|TSV)$/ })).toHaveCount(0)
  await expect(page.getByRole("link", { name: /Open PDF/ })).toBeVisible()
})
