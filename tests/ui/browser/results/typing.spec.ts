import { expect, serveCrop, test } from "../../fixtures/results/gallery"
import { observeLiveRegion } from "../../harness/live"
import type { SearchPayload } from "../../../../ui/results/api"

function holdResponse<T = void>() {
  let release!: (value: T) => void
  const promise = new Promise<T>((resolve) => { release = resolve })
  return { promise, resolve: release }
}

interface Metrics {
  score: number
  aborted: string[]
}
declare global {
  interface Window { resultMetrics: Metrics }
}

test("UI-12: aborting keyword searches settle without automatic hybrid calls, keeping stable layout and focus", async ({ gallery, page }) => {
  await page.clock.install()
  await page.addInitScript(() => {
    window.resultMetrics = { score: 0, aborted: [] }
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname === "/v1/search" && url.searchParams.has("q")) {
        init?.signal?.addEventListener("abort", () => window.resultMetrics.aborted.push(url.searchParams.get("q") ?? ""))
      }
      return original(input, init)
    }
  })
  await serveCrop(page, 200)
  await gallery.open()
  const cards = page.getByRole("gridcell")
  await expect(cards).toHaveCount(24)
  await gallery.clean("R1")
  const box = page.getByRole("combobox").first()
  const methods: string[] = []
  await page.route(/\/v1\/search(?:\?|$)/, async (route) => {
    const req = route.request()
    const post = req.method() === "POST"
    methods.push(post ? `POST:${(req.postDataJSON() as { mode?: string }).mode ?? "hybrid"}` : `GET:${new URL(req.url()).searchParams.get("mode") ?? ""}`)
    const response = await route.fetch()
    const payload = await response.json() as SearchPayload
    await route.fulfill({ response, json: {
      ...payload, data: payload.data.slice(0, 5),
      meta: { ...payload.meta, degraded: false, degradedReason: null, abstained: false, coverage: null },
    } })
  })
  const live = observeLiveRegion(page)
  await page.clock.pauseAt(Date.now() + 5_000)
  const before = await live.read()
  await box.fill("ho")
  await page.clock.runFor(35)
  await expect.poll(() => methods).toEqual(["GET:keyword"])
  await box.fill("household debt")
  await page.clock.runFor(35)
  await expect(cards).toHaveCount(5)
  await expect.poll(() => page.evaluate(() => window.resultMetrics.aborted)).toContain("ho")
  await expect(page.getByText("Showing keyword matches. Better ranking in a moment.")).toHaveCount(0)
  await page.evaluate(() => {
    new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) window.resultMetrics.score += (entry as PerformanceEntry & { value: number }).value
    }).observe({ type: "layout-shift" })
  })
  const status = page.getByTestId("results-status")
  const pendingHeight = (await status.boundingBox())?.height
  const position = await page.getByRole("button", { name: "Show more" }).boundingBox()
  // Advance past the 300ms typing pause and 1000ms announcement quiet timer: zero hybrid POST calls.
  await page.clock.runFor(1100)
  await page.clock.resume()
  expect(methods).toEqual(["GET:keyword", "GET:keyword"])
  await expect(box).toBeFocused()
  await expect.poll(async () => (await live.read()).seq).toBe(before.seq + 1)
  await gallery.clean("R1")
  const after = await page.getByRole("button", { name: "Show more" }).boundingBox()
  expect((await status.boundingBox())?.height).toBe(pendingHeight)
  expect(after?.y).toBe(position?.y)
  expect(await page.evaluate(() => window.resultMetrics.score)).toBeLessThan(0.01)

  const submit = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/v1/search")
  await box.press("Enter")
  const response = await submit
  expect(new URL(response.url()).searchParams.get("mode")).toBe("keyword")
  expect(new URL(response.url()).searchParams.get("q")).toBe("household debt")
  expect(methods.filter((m) => m.startsWith("POST:"))).toEqual([])
})

test("results: first search uses skeleton slots until results arrive", async ({ gallery, page }) => {
  const gate = holdResponse()
  const ready = holdResponse<number>()
  await page.route(/\/v1\/search(?:\?|$)/, async (route) => {
    const response = await route.fetch()
    ready.resolve(response.status())
    await gate.promise
    await route.fulfill({ response })
  })
  await gallery.open("?q=household+debt")
  expect(await ready.promise).toBe(200)
  await expect(page.getByTestId("results-skeleton")).toBeVisible()
  await expect(page.getByTestId("results-skeleton").locator(":scope > div")).toHaveCount(12)
  await gallery.clean("R4")
  gate.resolve()
  await expect(page.getByRole("gridcell")).toHaveCount(24)
  await gallery.clean("R1")
})
