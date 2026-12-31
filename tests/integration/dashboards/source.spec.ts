import { expect, it } from "vitest"
import { dashboardHarness, seedItem, tile } from "./helpers"

it("AC-77: every tile, point, cell and item metadata field resolves through /source to its page and bbox; publisher and edition date resolve to their page", async ctx => {
  const h = await dashboardHarness(ctx)
  const chart = await seedItem(h)
  const table = await seedItem(h, "table")
  const first = await h.create([tile(chart.itemId), { ...tile(table.itemId, "table"), kind: "table" }])
  const { view } = await h.get(first.id)
  const source = async (index: number, query = "") => {
    const url = new URL(view.tiles[index].sourceUrl, "http://localhost")
    new URLSearchParams(query).forEach((v,k) => { url.searchParams.set(k,v) })
    const response = await h.call("GET",url.pathname + url.search)
    expect(response.status, url.pathname).toBe(200)
    return await response.json() as { pageNo: number; bbox: unknown; target: { pageNo: number; bbox: unknown } }
  }
  expect(await source(0)).toMatchObject({ pageNo: chart.item.pageNo, bbox: chart.item.bbox })
  for (const field of ["title", "caption", "axis_label", "unit", "source_line", "publisher", "edition_date"]) {
    const { target } = await source(0, "field=" + field)
    const docLevel = field === "publisher" || field === "edition_date"
    expect(target.pageNo).toBe(docLevel ? 1 : chart.item.pageNo)
    if (docLevel) expect(target.bbox).toBeNull()
    else expect(target.bbox).toBeTruthy()
  }
  for (const s of chart.item.chart?.series ?? []) for (const point of s.observations) {
    expect((await source(0, "observationId=" + point.id)).target).toMatchObject({ pageNo: chart.item.pageNo, bbox: point.bbox ?? chart.item.bbox })
  }
  for (const cell of table.item.table?.cells ?? []) {
    expect((await source(1, "cellId=" + cell.id)).target).toMatchObject({ pageNo: table.item.pageNo, bbox: cell.bbox ?? table.item.bbox })
  }
})
