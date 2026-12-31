import { expect, test } from "../../fixtures/results/gallery"
import { collect, expectCleanState, login } from "../../harness/clean-state"

test("UI-19: empty filtered results clear all chips and an empty query result lists at most five nearest titles", async ({ page, gallery }) => {
  await gallery.open("?q=mortgage&kind=table&from=2020-01&to=2020-12")
  await expect(page.getByText("No charts match these filters.")).toBeVisible()
  await expect(page.getByTestId("empty-library")).toHaveCount(0)
  await gallery.clean("R9")
  await page.getByRole("button", { name: "Search all reports" }).click()
  await expect(page.getByRole("button", { name: /^Remove filter:/ })).toHaveCount(0)
  await expect(page.getByRole("gridcell").first()).toBeVisible()
  await gallery.clean("R1")
  const titles = Array.from({ length: 6 }, (_, i) => "Mortgage lending outlook " + String(i + 1))
  await page.route("**/v1/search/suggest?*", (route) => route.fulfill({ json: { suggestions: titles } }))
  await gallery.open("?q=zzzzqx")
  await expect(page.getByText('No charts match "zzzzqx".')).toBeVisible()
  await expect(page.getByTestId("empty-library")).toHaveCount(0)
  const nearest = page.getByTestId("results-empty").getByRole("button")
  await expect(nearest).toHaveText(titles.slice(0, 5))
  await gallery.clean("R10")
})

test("results: empty library shows Add PDFs CTA to /sources and stays distinct from filtered zero results", async ({ page, freshRoot }) => {
  const server = await freshRoot({ empty: true })
  const telemetry = await collect(page, server.url)
  await login(page, server.tokenUrl)
  telemetry.reset()

  const emptyLibrary = page.getByTestId("empty-library")
  await expect(emptyLibrary).toBeVisible()
  const addPdfsLink = emptyLibrary.getByRole("link", { name: "Add PDFs" })
  await expect(addPdfsLink).toBeVisible()
  await expect(addPdfsLink).toHaveAttribute("href", "/sources")
  await expect(page.getByText("No charts match these filters.")).toHaveCount(0)
  await expect(page.getByText('No charts match "".')).toHaveCount(0)
  await expectCleanState(page, "empty-library", {
    ready: '[data-testid="empty-library"]',
    telemetry,
  })

  // Filtered zero results stay distinct from the unfiltered empty-library onboarding CTA
  await page.goto(`${server.url}/?kind=table`, { waitUntil: "domcontentloaded" })
  await expect(page.getByText("No charts match these filters.")).toBeVisible()
  await expect(page.getByTestId("empty-library")).toHaveCount(0)
  await page.getByRole("button", { name: "Search all reports" }).click()
  await expect(emptyLibrary).toBeVisible()

  // Clicking the empty-library Add PDFs CTA opens /sources cleanly
  await emptyLibrary.getByRole("link", { name: "Add PDFs" }).click()
  await expect(page).toHaveURL(`${server.url}/sources`)
  await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()
  await expectCleanState(page, "sources-from-empty-cta", {
    ready: "main h1",
    telemetry,
  })
})
