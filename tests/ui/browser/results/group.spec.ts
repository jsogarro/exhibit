import { expect, test } from "../../fixtures/results/gallery"

test("UI-16: Group by report sends groupBy=document and arrow keys traverse edition strips newest first", async ({ page, gallery }) => {
  await gallery.open("?q=household+debt")
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  const request = page.waitForRequest((r) => {
    const u = new URL(r.url())
    return r.method() === "GET" && u.pathname === "/v1/search" && u.searchParams.get("groupBy") === "document" && u.searchParams.get("mode") === "keyword"
  })
  await page.getByRole("button", { name: "Group by report" }).click()
  await request
  const strips = page.getByTestId("report-strip")
  await expect(strips.first()).toBeVisible()
  const headings = await strips.getByRole("heading").allTextContents()
  const periods = headings.map((heading) => Date.parse(heading.split(" · ")[1] + " 1 UTC"))
  expect(periods.length).toBeGreaterThan(1)
  expect(new Set(periods).size).toBe(periods.length)
  expect(periods).toEqual(periods.toSorted((a, b) => b - a))
  const cards = strips.first().getByRole("gridcell")
  await cards.first().focus()
  await page.keyboard.press("ArrowRight")
  await expect(cards.nth(1)).toBeFocused()
  await gallery.clean("R3")
})
