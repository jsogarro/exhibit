import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"
import { serveCrop } from "../../fixtures/results/gallery"

test("results: typing, Enter, question-shaped queries, shortcuts, retry, paging and history make zero gateway attempts with a dummy key", async ({
  page,
  freshRoot,
}) => {
  const server = await freshRoot({
    seeds: ["results"],
    env: { OPENROUTER_API_KEY: "dummy-key-zero-gateway-test" },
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

  const homeUrl = page.url()
  const cards = page.getByRole("gridcell")
  await expect(cards).toHaveCount(24)

  // 1. Typing + Enter on paginated keyword query (30 matches -> 24 on page 1, 6 on page 2)
  const box = page.getByRole("combobox").first()
  await box.fill("ho")
  await box.fill("household debt")
  await box.press("Enter")
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await expect(cards).toHaveCount(24)

  // 2. History Back to Home and Forward back to keyword search
  await page.goBack()
  await expect(page).toHaveURL(homeUrl)
  await expect(page.getByTestId("result-count")).toContainText("60 ")
  await page.goForward()
  await expect(page).toHaveURL(/q=household\+debt/)
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await expect(cards).toHaveCount(24)

  // 3. Paging via Show more loads page 2 (24 -> 30 unique items)
  await page.getByRole("button", { name: "Show more" }).click()
  await expect(cards).toHaveCount(30)

  // 4. Retry after injected 500 error on paginated keyword search
  let failSearch = true
  await page.route(/\/v1\/search(?:\?|$)/, (route) => {
    if (failSearch) {
      return route.fulfill({ status: 500, contentType: "application/problem+json", json: { code: "internal", status: 500 } })
    }
    return route.continue()
  })
  await box.fill("household debt")
  await box.press("Enter")
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible()
  failSearch = false
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await expect(cards).toHaveCount(24)
  await page.unroute(/\/v1\/search(?:\?|$)/)

  // 5. Question-shaped input stays keyword search and Ctrl/Cmd+Enter does not trigger Ask
  await box.fill("What happened to household debt?")
  await box.press("Control+Enter")
  await box.press("Meta+Enter")
  await box.press("Enter")
  await expect(page).toHaveURL(/q=What\+happened\+to\+household\+debt%3F/)
  expect(page.url()).not.toContain("ask=")

  // 6. Global shortcuts (/, ?, Esc, hidden G-routes, active G L -> G S -> G H)
  await page.locator("#results-heading").focus()
  await page.keyboard.press("?")
  await expect(page.getByTestId("shortcut-sheet")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("shortcut-sheet")).not.toBeVisible()
  await page.keyboard.press("/")
  await expect(box).toBeFocused()
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await expect(box).not.toBeFocused()
  for (const hidden of ["c", "d"]) {
    await page.keyboard.press("g")
    await page.keyboard.press(hidden)
    await expect(page).toHaveURL(/q=What\+happened\+to\+household\+debt%3F/)
  }
  await page.keyboard.press("g")
  await page.keyboard.press("l")
  await expect(page).toHaveURL(`${server.url}/library`)
  await page.locator("main h1").click()
  await page.keyboard.press("g")
  await page.keyboard.press("s")
  await expect(page).toHaveURL(`${server.url}/sources`)
  await page.locator("main h1").click()
  await page.keyboard.press("g")
  await page.keyboard.press("h")
  await expect(page).toHaveURL(`${server.url}/`)
  await expect(cards).toHaveCount(24)
  await expectCleanState(page, "mvp-zero-gateway-end", { ready: '[role="gridcell"]', telemetry })

  // Assert zero gateway attempts on the recording transport and zero POST /v1/search requests
  expect(postSearchRequests).toEqual([])
  expect(await server.control.gatewayRequests()).toEqual({ count: 0, tasks: [] })
})
