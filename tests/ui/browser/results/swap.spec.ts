import { expect, test } from "../../fixtures/results/gallery"

test("results: MVP typing keeps focused keyword cards stable without automatic hybrid swap or Update results", async ({ gallery, page }) => {
  await page.clock.install()
  await gallery.open()
  const cards = page.getByRole("gridcell")
  await expect(cards).toHaveCount(24)
  const postCalls: string[] = []
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/v1/search") {
      postCalls.push(req.url())
    }
  })

  const input = page.getByRole("combobox").first()
  await page.clock.pauseAt(Date.now() + 5_000)
  await input.fill("household debt")
  await page.clock.runFor(40)
  await expect(page.getByTestId("result-count")).toContainText("30 ")
  await expect(page.getByTestId("results-status")).not.toContainText("Better ranking in a moment.")

  await cards.first().focus()
  const ids = () => cards.evaluateAll((cells) => cells.map((cell) => cell.getAttribute("data-item-id")))
  const keywordOrder = await ids()

  await page.clock.runFor(500)
  await page.clock.resume()
  expect(postCalls).toEqual([])
  await expect(page.getByRole("button", { name: "Update results" })).toHaveCount(0)
  await expect(cards.first()).toBeFocused()
  expect(await ids()).toEqual(keywordOrder)
  await gallery.clean("R1")
})
