import { describe, expect, it } from "vitest"

import {
  boxesIntersect,
  extractSvgGraphicBoxes,
  filterChartsWithoutGraphics,
} from "../../../core/domain/extraction/stage1/graphics"
import type { BoundingBox, DetectedItem } from "../../../core/domain/extraction/stage1/prompt"

function makeItem(overrides: Partial<DetectedItem> = {}): DetectedItem {
  return {
    kind: "chart",
    title: "Figure A. Market depth",
    title_printed: true,
    summary: "Summary text.",
    box_2d: [200, 150, 350, 850],
    ...overrides,
  }
}

describe("extraction/stage1-graphics", () => {
  it("extractSvgGraphicBoxes ignores glyph definitions, clipPaths, and page background rect on text-only SVGs", () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="612pt" height="792pt" viewBox="0 0 612 792">',
      "<defs>",
      '<g id="glyph-0-1"><path d="M 1 0 L 5 0 L 5 -7 L 1 -7 Z"/></g>',
      "</defs>",
      '<rect x="0" y="0" width="612" height="792" fill="rgb(100%, 100%, 100%)"/>',
      '<clipPath id="clip-0"><path d="M 0 0 L 612 0 L 612 792 L 0 792 Z"/></clipPath>',
      '<g fill="rgb(0%, 0%, 0%)"><use xlink:href="#glyph-0-1" x="72" y="200"/></g>',
      "</svg>",
    ].join("\n")

    expect(extractSvgGraphicBoxes(svg)).toEqual([])
  })

  it("extractSvgGraphicBoxes normalizes transformed vector paths and defs-referenced raster images", () => {
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 600 800">',
      "<defs>",
      '<image id="source-5" x="0" y="0" width="500" height="400" xlink:href="data:image/jpeg;base64,AA=="/>',
      "</defs>",
      '<path fill="none" stroke-width="2" stroke="rgb(14%, 38%, 58%)" d="M 0 0 L 450 0" transform="matrix(1, 0, 0, -1, 60, 48)"/>',
      '<use xlink:href="#source-5" transform="matrix(0.5, 0, 0, 0.5, 120, 200)"/>',
      '<path fill="none" stroke="none" d="M 100 500 L 400 700"/>',
      "</svg>",
    ].join("\n")

    const boxes = extractSvgGraphicBoxes(svg)
    expect(boxes).not.toBeNull()
    expect(boxes).toHaveLength(2)
    // Top header rule (stroke-width 2 -> ±1pt): x 59..511 / 600, y 47..49 / 800
    expect(boxes?.[0].x).toBeCloseTo(59 / 600, 4)
    expect(boxes?.[0].y).toBeCloseTo(47 / 800, 4)
    expect(boxes?.[0].w).toBeCloseTo(452 / 600, 4)
    // Raster image at x: 120..370 / 600 = 0.2..0.6167, y: 200..400 / 800 = 0.25..0.5
    expect(boxes?.[1].x).toBeCloseTo(0.2, 3)
    expect(boxes?.[1].y).toBeCloseTo(0.25, 3)
    expect(boxes?.[1].w).toBeCloseTo(250 / 600, 3)
    expect(boxes?.[1].h).toBeCloseTo(0.25, 3)
  })

  it("extractSvgGraphicBoxes handles nested group transforms, relative path commands, and fails open on missing viewBox", () => {
    expect(extractSvgGraphicBoxes("<svg></svg>")).toBeNull()
    expect(extractSvgGraphicBoxes('<svg viewBox="0 0 0 100"></svg>')).toBeNull()

    const svg = [
      '<svg viewBox="0 0 100 100">',
      '<g transform="translate(10, 20) scale(2)">',
      '<path fill="rgb(0%,0%,0%)" d="m 5 5 l 10 0 v 5 h -10 z"/>',
      "</g>",
      '<path stroke="rgb(0%,0%,0%)" fill="none" d="M 10 10 C 20 10 30 20 40 20 Q 45 25 50 30 A 5 5 0 0 1 60 40"/>',
      '<image x="70" y="70" width="20" height="10"/>',
      '<use xlink:href="#surface-1" x="80" y="10"/>',
      "</svg>",
    ].join("\n")

    const boxes = extractSvgGraphicBoxes(svg)
    expect(boxes).not.toBeNull()
    expect(boxes).toHaveLength(4)
    expect(boxes?.[0]).toEqual({ x: 0.2, y: 0.3, w: 0.2, h: 0.1 })
    expect(boxes?.[1]).toEqual({ x: 0.1, y: 0.1, w: 0.5, h: 0.3 })
    expect(boxes?.[2]).toEqual({ x: 0.7, y: 0.7, w: 0.2, h: 0.1 })
    expect(boxes?.[3]).toEqual({ x: 0.8, y: 0.1, w: 0, h: 0 })
  })

  it("filterChartsWithoutGraphics drops charts outside graphics, keeps charts with graphics, always keeps tables, and fails open on null", () => {
    const headerOnly: readonly BoundingBox[] = [{ x: 0.1, y: 0.05, w: 0.8, h: 0.002 }]
    const chartBox: BoundingBox = { x: 0.15, y: 0.2, w: 0.7, h: 0.25 }
    const chartItem = makeItem({ kind: "chart", title: "Figure 1.1", box_2d: [200, 150, 450, 850] })
    const noteItem = makeItem({ kind: "chart", title: "Figure A. Note", box_2d: [600, 150, 720, 850] })
    const tableItem = makeItem({ kind: "table", title: "Table 1", box_2d: [600, 150, 720, 850] })
    const nullBoxChart = makeItem({ kind: "chart", title: "No Box Chart", box_2d: null })

    // Fail-open when graphicBoxes is null
    expect(filterChartsWithoutGraphics([chartItem, tableItem], null)).toEqual({
      items: [chartItem, tableItem],
      dropped: 0,
    })

    // Header-only page: drops charts in body, keeps text table
    expect(filterChartsWithoutGraphics([chartItem, noteItem, tableItem], headerOnly)).toEqual({
      items: [tableItem],
      dropped: 2,
    })

    // Empty page graphics: drops null-box chart too, keeps table
    expect(filterChartsWithoutGraphics([nullBoxChart, tableItem], [])).toEqual({
      items: [tableItem],
      dropped: 1,
    })

    // Page with chart graphic in upper region: keeps chart, drops note below, keeps table
    expect(filterChartsWithoutGraphics([chartItem, noteItem, tableItem], [chartBox])).toEqual({
      items: [chartItem, tableItem],
      dropped: 1,
    })

    expect(boxesIntersect({ x: 0.1, y: 0.2, w: 0.2, h: 0.2 }, { x: 0.31, y: 0.2, w: 0.1, h: 0.1 }, 0.02)).toBe(true)
    expect(boxesIntersect({ x: 0.1, y: 0.2, w: 0.2, h: 0.2 }, { x: 0.35, y: 0.2, w: 0.1, h: 0.1 }, 0.02)).toBe(false)
  })
})
