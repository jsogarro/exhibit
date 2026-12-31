import { RESULTS_FIXTURE } from "../../fixtures/results/seed"
import { serveCrop } from "../../fixtures/results/gallery"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

test("results: frozen fixture keyword matches by institution, report, title and year appear on page one with correct filter membership, no-match recovery and zero gateway calls", async ({
  page,
  freshRoot,
}) => {
  const server = await freshRoot({
    seeds: ["results"],
    env: { OPENROUTER_API_KEY: "dummy-key-n5-keyword-fixture" },
  })
  const telemetry = await collect(page, server.url)
  await serveCrop(page)
  await login(page, server.tokenUrl)
  telemetry.reset()

  const postSearchRequests: string[] = []
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/v1/search") {
      postSearchRequests.push(req.url())
    }
  })

  const box = page.getByRole("combobox").first()
  const cards = page.getByRole("gridcell")
  await expect(cards).toHaveCount(24)

  // 1. Match by institution ("BoE") -> BoE items on page one, all matching BoE
  await box.fill("BoE")
  await box.press("Enter")
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await expect(cards).toHaveCount(24)
  await expect(cards.first()).toContainText("BoE Credit Conditions")

  // 2. Match by report ("Credit Conditions Review") -> expected BoE report items ranked on page one
  await box.fill("Credit Conditions Review")
  await box.press("Enter")
  await expect(page.getByTestId("result-count")).toContainText("35 ")
  await expect(cards).toHaveCount(24)
  for (const card of await cards.all()) {
    await expect(card).toContainText("BoE Credit Conditions")
  }
  await expect(cards.first()).toContainText("Mortgage lending outlook")

  // 3. Match by title ("Household debt arrears by income band") -> exact item on page one
  await box.fill(RESULTS_FIXTURE.tableTitle)
  await box.press("Enter")
  await expect(cards.first()).toContainText(RESULTS_FIXTURE.tableTitle)

  // 4. Match by year + institution/query ("household debt 2024") -> year chip applied, expected 2024 table on page one
  await box.fill("household debt 2024")
  await box.press("Enter")
  await expect(page.getByRole("button", { name: "Remove filter: 2024" })).toBeVisible()
  await expect(cards).toHaveCount(12)
  await expect(page.getByRole("grid")).toContainText(RESULTS_FIXTURE.tableTitle)
  for (const card of await cards.all()) {
    await expect(card).toContainText("2024")
  }

  // 5. Filter membership: narrow to Tables in 2024 -> strictly the 1 matching table
  const filtersBtn = page.getByRole("button", { name: /^Filters/ })
  const narrowSheet = await filtersBtn.isVisible()
  if (narrowSheet) await filtersBtn.click()
  await page.getByRole("radio", { name: "Tables 1" }).check()
  if (narrowSheet) await page.getByRole("button", { name: "Done" }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText(RESULTS_FIXTURE.tableTitle)

  // 6. Recovery from filtered no-matches ("mortgage table 2020" -> "Search all reports")
  await page.getByRole("button", { name: "Clear all" }).click()
  await box.fill("mortgage table 2020")
  await box.press("Enter")
  await expect(page.getByText("No charts match these filters.")).toBeVisible()
  await page.getByRole("button", { name: "Search all reports" }).click()
  await expect(page.getByRole("button", { name: /^Remove filter:/ })).toHaveCount(0)
  await expect(cards).toHaveCount(24)
  await expect(cards.first()).toContainText("Mortgage lending outlook")

  // 7. Recovery from query no-matches ("zzzzqx" -> edit to known title)
  await box.fill("zzzzqx")
  await box.press("Enter")
  await expect(page.getByText('No charts match "zzzzqx".')).toBeVisible()
  await box.fill(RESULTS_FIXTURE.unprintedTitle)
  await box.press("Enter")
  await expect(page.getByRole("grid")).toContainText(RESULTS_FIXTURE.unprintedTitle)

  await expectCleanState(page, "n5-keyword-fixture", { ready: '[role="gridcell"]', telemetry })
  expect(postSearchRequests).toEqual([])
  expect(await server.control.gatewayRequests()).toEqual({ count: 0, tasks: [] })
})
