import { expect, test } from "../../fixtures/lightbox/browser"
import { bbox, fieldBox } from "../../fixtures/lightbox/recordings"
test("UI-25: On page outlines the region and dims outside; every Details field and figure row opens On page at the bbox /source returns, document fields at the page", async ({ page, gallery, lightbox }) => {
  await lightbox("chart", "page")
  const image = page.getByTestId("source-page")
  const outline = page.getByTestId("region-outline")
  async function check(box: typeof bbox) {
    await expect(outline).toBeVisible()
    const rect = await image.boundingBox()
    const stroke = await outline.boundingBox()
    if (!rect || !stroke) throw new Error("Missing rendered page geometry")
    expect(Math.abs(stroke.x - rect.x - rect.width * box.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(stroke.y - rect.y - rect.height * box.y)).toBeLessThanOrEqual(1)
    expect(Math.abs(stroke.width - rect.width * box.w)).toBeLessThanOrEqual(1)
    expect(Math.abs(stroke.height - rect.height * box.h)).toBeLessThanOrEqual(1)
    expect(await outline.evaluate(el => getComputedStyle(el).boxShadow)).toContain("0.4")
  }
  await check(bbox)
  await gallery.clean("L3")
  const showDetails = async () => {
    const sheet = page.getByRole("button", { name: "Details", exact: true })
    if (await sheet.isVisible()) await sheet.click()
  }
  for (const [name, target] of [["Title", "field=title"], ["Source note", "field=source_line"], ["Q2", "observationId=second"], ["Publisher", "field=publisher"], ["Edition", "field=edition_date"]]) {
    await showDetails()
    const request = page.waitForResponse(res => res.url().includes(target))
    await page.getByRole("link", { name: new RegExp(name) }).first().click()
    await request
    if (name === "Publisher" || name === "Edition") await expect(outline).toHaveCount(0)
    else await check(fieldBox)
  }
  for (const name of ["Report", "Page"]) {
    await showDetails()
    await page.getByRole("link", { name: new RegExp("^" + name + ":") }).click()
    await expect(image).toBeVisible()
    await expect(outline).toHaveCount(0)
  }
  await lightbox("cells")
  await showDetails()
  const cellSource = page.waitForResponse(res => res.url().includes("cellId=r1"))
  await page.getByRole("link", { name: /Row 1, column 1/ }).click()
  await cellSource
  await check(fieldBox)
})
