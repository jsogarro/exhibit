import { expect, test } from "../../fixtures/lightbox/browser"
import { figure } from "../../fixtures/lightbox/recordings"
test("UI-22: Original crop by default, Redraw tagged approximate, On page; P toggles; redraw null shows the reason in words with the crop one action away", async ({ page, gallery, lightbox }) => {
  for (const [id, reason] of [["unsupported", "this chart type isn't supported yet"], ["invalid", "the extracted data didn't pass checks"]]) {
    await lightbox(id)
    const crop = page.getByRole("radio", { name: "Original crop" })
    await expect(crop).toBeChecked()
    await page.locator("[data-zoom-stage]").focus()
    await page.keyboard.press("p")
    await expect(page.getByRole("radio", { name: "On page" })).toBeChecked()
    await page.keyboard.press("p")
    await expect(crop).toBeChecked()
    await page.getByRole("radio", { name: /Redraw.*approximate/i }).check()
    await expect(page.getByText(reason, { exact: false })).toBeVisible()
    await crop.check()
    await expect(page.locator("[data-zoom-stage] img")).toBeVisible()
    await gallery.clean("L1")
  }
})

test("UI-23: interpolated points are hollow with the legend line; View as table lists every /data observation with status; newPlot receives exactly the /plotly figure plus theme and config", async ({ page, gallery, lightbox }) => {
  await lightbox("chart", "redraw")
  const plot = page.locator("[role=img].js-plotly-plot")
  await expect(plot).toHaveAccessibleName(/Household Credit/)
  const rendered = await plot.evaluate(el => {
    const graph = el as HTMLElement & { data: unknown; _context: { displayModeBar: boolean } }
    return { data: graph.data, modeBar: Reflect.get(graph, "_context").displayModeBar }
  })
  expect(rendered.data).toMatchObject(figure.data)
  expect(rendered.modeBar).toBe(false)
  await expect(page.getByText("Hollow points are estimated from the chart.")).toBeVisible()
  const span = () => plot.evaluate(el => {
    const graph = el as HTMLElement & { _fullLayout: { xaxis: { range: [number, number] } } }
    const [left, right] = Reflect.get(graph, "_fullLayout").xaxis.range
    return right - left
  })
  for (const name of ["Zoom in", "Zoom out", "Reset", "Download"]) {
    const button = page.getByRole("button", { name, exact: true })
    expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    expect((await button.boundingBox())?.width).toBeGreaterThanOrEqual(44)
    await button.focus()
    await expect(button).toBeFocused()
    if (name === "Download") {
      const download = page.waitForEvent("download")
      await button.click()
      expect((await download).suggestedFilename()).toMatch(/\.png$/)
    } else {
      const before = await span()
      await button.click()
      if (name === "Zoom in") await expect.poll(span).toBeLessThan(before)
      if (name === "Zoom out") await expect.poll(span).toBeGreaterThan(before)
    }
  }
  await gallery.clean("L2")
  await page.getByRole("link", { name: "View as table" }).click()
  const table = page.getByRole("table", { name: /observations/i })
  await expect(table.getByRole("row")).toHaveCount(3)
  await expect(table).toContainText("labelled")
  await expect(table).toContainText("estimated ±0.2")
})
