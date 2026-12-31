import type { Page, Route } from "@playwright/test"
import sharp from "sharp"
import { HOSTILE_STRINGS } from "../base/seed"

export const citation = "Survey Office, Credit survey, March 2025, p. 3"
export const bbox = { x: 0.1, y: 0.2, w: 0.7, h: 0.5 }
export const fieldBox = { x: 0.25, y: 0.32, w: 0.12, h: 0.06 }
const chartDrawing = '<path d="M55 60V360H610" fill="none" stroke="#777"/><path d="M65 304L158 270L244 283L331 210L416 176L503 183L596 97" fill="none" stroke="#347668" stroke-width="5"/>'
const chartImage = sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420"><rect width="640" height="420" fill="white"/><g font-family="sans-serif" fill="#2f3431"><text x="35" y="35" font-size="20">Household debt by quarter</text><text x="58" y="390">Q1</text><text x="562" y="390">Q2</text></g>' + chartDrawing + '</svg>')).png().toBuffer()
const tableImage = sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420"><rect width="640" height="420" fill="white"/><path d="M40 140H600M40 200H600M40 260H600" stroke="#838982"/><g font-family="sans-serif" fill="#24332f" font-size="22"><text x="40" y="85">Household debt survey</text><text x="50" y="180">Period</text><text x="400" y="180">Balance</text><text x="50" y="240">First quarter</text><text x="400" y="240">4.0</text></g></svg>')).png().toBuffer()
const points = [
  { id: "first", x: { value: "Q1" }, y: 4, status: "labelled" },
  { id: "second", x: { value: "Q2" }, y: 5, status: "interpolated", error_abs: 0.2 },
]
export const figure = { data: [{ type: "scatter", mode: "lines+markers", x: ["Q1", "Q2"], y: [4, 5], marker: { symbol: ["circle", "circle-open"] } }], layout: { showlegend: false } }

function sourceBox(url: URL) {
  const field = url.searchParams.get("field")
  if (field === "publisher" || field === "edition_date") return null
  if (field || url.searchParams.has("observationId") || url.searchParams.has("cellId")) return fieldBox
  return bbox
}

function detail(id: string, url: URL) {
  const current = url.searchParams.get("version") === "itv_current"
  return {
    itemId: id, itemVersionId: current ? "itv_current" : "version-" + id, documentId: "survey", documentVersionId: "march",
    pageNo: 3, title: HOSTILE_STRINGS.title, titlePrinted: true,
    kind: ["cells", "empty"].includes(id) ? "table" : "chart", summary: "Household debt rose.",
    publisherName: "Survey Office", documentTitle: "Credit survey", editionLabel: "March 2025",
    supersededBy: id === "older" && !current ? "itv_current" : null,
  }
}

function figureData(details: ReturnType<typeof detail>) {
  const cells = details.itemId === "cells" ? [{ id: "r1", row: 0, col: 0, text: "4", value: 4, status: "labelled" }] : []
  return { ...details, bbox, sourceLine: "Survey returns",
    chart: details.kind === "chart" ? { series: [{ name: "Debt", observations: points }] } : null,
    table: details.kind === "table" ? { cells } : null,
  }
}

async function itemResponse(route: Route) {
  const url = new URL(route.request().url())
  const parts = url.pathname.split("/")
  const id = parts[3]
  const action = parts.at(4)
  const details = detail(id, url)
  if (id === "gone") return route.fulfill({ status: 404, json: { code: "not_found", status: 404 } })
  switch (action) {
    case undefined: return route.fulfill({ json: details })
    case "crop": return route.fulfill({ contentType: "image/png", body: await (details.kind === "table" ? tableImage : chartImage) })
    case "citation": return route.fulfill({ json: { text: citation } })
    case "plotly": {
      const reasons: Record<string, string | undefined> = { unsupported: "no_helper_for_shape", invalid: "invalid_tool_input" }
      const reason = reasons[id] ?? null
      return route.fulfill({ json: { redraw: reason ? null : figure, redrawReason: reason } })
    }
    case "data": return route.fulfill({ json: figureData(details) })
    case "source": return route.fulfill({ json: { ...details, bbox, pageUrl: "/v1/assets/sample-page", pageWidthPt: 500, pageHeightPt: 700, target: { bbox: sourceBox(url) } } })
    case "export": {
      const format = url.searchParams.get("format") ?? "csv"
      if (format === "png") {
        return route.fulfill({
          contentType: "image/png",
          headers: { "Content-Disposition": "attachment; filename=survey.png" },
          body: await (details.kind === "table" ? tableImage : chartImage),
        })
      }
      return route.fulfill({ headers: { "Content-Disposition": "attachment; filename=survey." + format }, body: "4" })
    }
    default: return route.fallback()
  }
}

export async function recordings(page: Page) {
  await page.route("**/v1/assets/sample-page", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="700"><rect width="500" height="700" fill="white"/><path d="M65 410L150 345L240 361L355 270L432 220" stroke="#347668" stroke-width="4" fill="none"/></svg>' }))
  await page.route("**/v1/search", async route => {
    const request = route.request()
    const similar = request.method() === "POST" && (request.postDataJSON() as { similarTo?: string }).similarTo
    if (!similar) return route.fallback()
    const data = ["chart", "unsupported", "invalid", "cells", "empty", "older", "extra"].map(itemId => ({ itemId, title: "Related " + itemId }))
    return route.fulfill({ json: { data } })
  })
  await page.route(/\/v1\/items\/[^/?]+(?:\/[^/?]+)?(?:\?.*)?$/, itemResponse)
}
