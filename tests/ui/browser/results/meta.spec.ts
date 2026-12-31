import { expect, test } from "../../fixtures/results/gallery"
import { searchMeta } from "../../fixtures/results/responses"

const reasons = {
  semantic_unavailable: "Showing keyword matches; better ranking is unavailable right now.",
  index_building: "Showing keyword matches while the index builds.",
  timeout: "Showing keyword matches; better ranking took too long.",
  index_stale: "Some results may be out of date while the index catches up.",
  rerank_skipped: "Ranking is simpler than usual right now.",
} as const

test("UI-18: degraded reasons, coverage and abstention show their exact reader-facing copy", async ({ page, gallery }) => {
  for (const [reason, copy] of Object.entries(reasons)) {
    await searchMeta(page, { degraded: true, degradedReason: reason as keyof typeof reasons, coverage: { total: 4, vectorReady: 2, keywordReady: 4 }, abstained: true })
    await gallery.open("?q=household+debt")
    await expect(page.getByTestId("results-status")).toHaveText(copy + "2 reports are still being indexed; their charts match on keywords only.")
    await expect(page.getByRole("heading", { name: "Closest matches, may not be what you want" })).toBeVisible()
    await expect(page.getByRole("gridcell").first()).toBeVisible()
    await gallery.clean("R6/R7/R8")
    await page.unroute(/\/v1\/search(?:\?|$)/)
  }
})

test("results: a failed search preserves the old cards and Try again recovers", async ({ page, gallery }) => {
  await page.clock.install()
  await gallery.open()
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  await page.route(/\/v1\/search(?:\?|$)/, (route) => route.fulfill({ status: 500, contentType: "application/problem+json", json: { code: "internal", status: 500 } }), { times: 1 })
  const box = page.getByRole("combobox").first()
  await page.clock.pauseAt(Date.now() + 5_000)
  await box.fill("household debt")
  await box.press("Enter")
  await page.clock.resume()
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible()
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  await gallery.clean("R11")
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await gallery.clean("R1")
})
