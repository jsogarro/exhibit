import { describe, expect, it } from "vitest"

import type { DetectedItem } from "../../../core/domain/extraction/stage1/prompt"
import {
  extractBboxWords,
  filterProseTables,
  mergeSplitTables,
  refineStage1Tables,
  type PageWordBox,
} from "../../../core/domain/extraction/stage1/tables"

function makeTable(overrides: Partial<DetectedItem> = {}): DetectedItem {
  return {
    kind: "table",
    title: "Selected Financial Data",
    title_printed: true,
    summary: "Summary of selected financial data.",
    column_headers: ["Metric", "2023", "2022"],
    key_figures: ["$120M"],
    box_2d: [100, 60, 300, 480],
    ...overrides,
  }
}

function makeChart(overrides: Partial<DetectedItem> = {}): DetectedItem {
  return {
    kind: "chart",
    title: "Revenue Trend",
    title_printed: true,
    axis_labels: ["USD billions"],
    summary: "Revenue grew steadily.",
    box_2d: [500, 60, 750, 480],
    ...overrides,
  }
}

function proseLine(y: number, xStart: number, tokens: readonly string[]): PageWordBox[] {
  let cursor = xStart
  const out: PageWordBox[] = []
  for (const tok of tokens) {
    const w = Math.max(0.015, tok.length * 0.007)
    out.push({ x: cursor, y, w, h: 0.012, text: tok })
    cursor += w + 0.006
  }
  return out
}

function tableRow(y: number, cols: readonly { readonly x: number; readonly tokens: readonly string[] }[]): PageWordBox[] {
  const out: PageWordBox[] = []
  for (const col of cols) {
    let cursor = col.x
    for (const tok of col.tokens) {
      const w = Math.max(0.01, tok.length * 0.007)
      out.push({ x: cursor, y, w, h: 0.011, text: tok })
      cursor += w + 0.005
    }
  }
  return out
}

describe("stage1 table backstops (w09k)", () => {
  it("extractBboxWords parses pdftotext -bbox XML, normalizes coordinates, decodes entities, and fails open on invalid input", () => {
    expect(extractBboxWords("<html><body></body></html>")).toBeNull()
    expect(extractBboxWords('<doc><page width="0" height="792"></page></doc>')).toBeNull()
    expect(extractBboxWords('<doc><page width="612" height="0"></page></doc>')).toBeNull()

    const html = [
      '<html><body><doc><page width="600.0" height="800.0">',
      '  <word xMin="60.0" yMin="80.0" xMax="120.0" yMax="96.0">R&amp;D</word>',
      '  <word xMin="300.0" yMin="80.0" xMax="360.0" yMax="96.0">&lt;10%&gt;</word>',
      '  <word xMin="420.0" yMin="80.0" xMax="480.0" yMax="96.0">&quot;A&#39;s&quot;</word>',
      "</page></doc></body></html>",
    ].join("\n")

    expect(extractBboxWords(html)).toEqual([
      { x: 0.1, y: 0.1, w: 0.1, h: 0.02, text: "R&D" },
      { x: 0.5, y: 0.1, w: 0.1, h: 0.02, text: "<10%>" },
      { x: 0.7, y: 0.1, w: 0.1, h: 0.02, text: "\"A's\"" },
    ])
  })

  it("w09k: filterProseTables drops wrapped prose paragraphs and TOC blocks while keeping numeric, qualitative, scanned, and chart items", () => {
    const words: PageWordBox[] = [
      // Prose paragraph inside box [100, 60, 260, 480] with inline numbers
      ...proseLine(0.12, 0.07, ["The", "composition", "of", "our", "most", "recent", "class", "was", "29%", "women"]),
      ...proseLine(0.145, 0.07, ["and", "24%", "Asian", "professionals", "across", "global", "divisions."]),
      ...proseLine(0.17, 0.07, ["Noninterest", "expense", "was", "$34.8", "billion,", "up", "12%,", "reflecting:"]),
      // TOC block inside box [300, 60, 470, 920]: labels on left + monotonic page integers on right
      ...tableRow(0.32, [{ x: 0.07, tokens: ["LIQUIDITY", "RISK"] }, { x: 0.87, tokens: ["94"] }]),
      ...tableRow(0.35, [{ x: 0.07, tokens: ["Overview"] }, { x: 0.87, tokens: ["94"] }]),
      ...tableRow(0.38, [{ x: 0.07, tokens: ["High-Quality", "Liquid", "Assets"] }, { x: 0.87, tokens: ["95"] }]),
      ...tableRow(0.41, [{ x: 0.07, tokens: ["Deposits"] }, { x: 0.87, tokens: ["96"] }]),
      // Real compact 2-row currency table inside box [500, 60, 620, 480] (unit header + bare integers)
      ...proseLine(0.515, 0.07, ["In", "millions", "of", "dollars"]),
      ...tableRow(0.54, [{ x: 0.07, tokens: ["Impairment", "losses"] }, { x: 0.40, tokens: ["338"] }]),
      ...tableRow(0.565, [{ x: 0.07, tokens: ["Total", "recoveries"] }, { x: 0.40, tokens: ["450"] }]),
      // Real qualitative (zero-number) multi-column table inside box [650, 60, 820, 920]
      ...tableRow(0.67, [{ x: 0.07, tokens: ["Sector"] }, { x: 0.45, tokens: ["Classification"] }]),
      ...tableRow(0.70, [{ x: 0.07, tokens: ["Agriculture"] }, { x: 0.45, tokens: ["Primary", "commodity"] }]),
      ...tableRow(0.73, [{ x: 0.07, tokens: ["Manufacturing"] }, { x: 0.45, tokens: ["Industrial", "output"] }]),
    ]

    const proseTable = makeTable({
      title: "The composition of our most recent class was 29% women",
      title_printed: false,
      box_2d: [100, 60, 260, 480],
    })
    const tocTable = makeTable({
      title: "LIQUIDITY RISK",
      box_2d: [300, 60, 470, 920],
    })
    const smallCurrencyTable = makeTable({
      title: "Life-to-date amounts on securities still held",
      box_2d: [500, 60, 620, 480],
    })
    const qualitativeTable = makeTable({
      title: "ANNEX TABLE 3.4.1 Sectoral classifications",
      box_2d: [650, 60, 820, 920],
    })
    const scannedTable = makeTable({
      title: "Scanned image table without PDF text",
      box_2d: [840, 60, 940, 480],
    })
    const fullPageTable = makeTable({
      title: "Fallback full-page table",
      box_2d: [0, 0, 1000, 1000],
    })
    const chart = makeChart({ box_2d: [100, 60, 260, 480] })

    // Fail-open when wordBoxes is null
    expect(filterProseTables([proseTable, tocTable], null)).toEqual({
      items: [proseTable, tocTable],
      dropped: 0,
    })

    const res = filterProseTables(
      [proseTable, tocTable, smallCurrencyTable, qualitativeTable, scannedTable, fullPageTable, chart],
      words,
    )
    expect(res.dropped).toBe(2)
    expect(res.items.map((item) => item.title)).toEqual([
      "Life-to-date amounts on securities still held",
      "ANNEX TABLE 3.4.1 Sectoral classifications",
      "Scanned image table without PDF text",
      "Fallback full-page table",
      "Revenue Trend",
    ])
  })

  it("w09k: mergeSplitTables consolidates duplicate boxes, unprinted row-group slices, same-title continuations, and headerless grid continuations while keeping separate stacked and side-by-side tables", () => {
    const words: PageWordBox[] = [
      // Left column: Level 3 rollforward split into 3 unprinted row-group slices (y=0.10..0.46)
      ...tableRow(0.11, [{ x: 0.07, tokens: ["$", "in", "millions"] }, { x: 0.30, tokens: ["2023"] }, { x: 0.39, tokens: ["2022"] }]),
      ...proseLine(0.13, 0.07, ["Corporate", "equities"]),
      ...tableRow(0.155, [{ x: 0.07, tokens: ["Beginning", "balance"] }, { x: 0.30, tokens: ["116"] }, { x: 0.39, tokens: ["115"] }]),
      ...tableRow(0.18, [{ x: 0.07, tokens: ["Ending", "balance"] }, { x: 0.30, tokens: ["199"] }, { x: 0.39, tokens: ["116"] }]),
      // Slice 2 (y=0.233..0.332, gapY=0.018 > 0.012, title_printed: false -> requires unprinted-title merge rule)
      ...proseLine(0.24, 0.07, ["Investments"]),
      ...tableRow(0.265, [{ x: 0.07, tokens: ["Beginning", "balance"] }, { x: 0.30, tokens: ["923"] }, { x: 0.39, tokens: ["1,125"] }]),
      ...tableRow(0.29, [{ x: 0.07, tokens: ["Ending", "balance"] }, { x: 0.30, tokens: ["949"] }, { x: 0.39, tokens: ["923"] }]),
      // Slice 3 (y=0.34..0.45, title_printed: true mistakenly on row-group label, headerless numeric continuation)
      ...tableRow(0.355, [{ x: 0.07, tokens: ["Purchases"] }, { x: 0.30, tokens: ["35"] }, { x: 0.39, tokens: ["40"] }]),
      ...tableRow(0.38, [{ x: 0.07, tokens: ["Ending", "balance"] }, { x: 0.30, tokens: ["75"] }, { x: 0.39, tokens: ["35"] }]),

      // Left column bottom: TWO separately titled stacked tables with explicit table numbers & close gap (y=0.55..0.85)
      ...proseLine(0.56, 0.07, ["ANNEX", "TABLE", "SF1.1.A", "Top", "consumers"]),
      ...tableRow(0.585, [{ x: 0.07, tokens: ["China"] }, { x: 0.30, tokens: ["54.4"] }, { x: 0.39, tokens: ["49.7"] }]),
      ...tableRow(0.61, [{ x: 0.07, tokens: ["India"] }, { x: 0.30, tokens: ["12.1"] }, { x: 0.39, tokens: ["11.0"] }]),
      ...proseLine(0.67, 0.07, ["ANNEX", "TABLE", "SF1.1.B", "Top", "producers"]),
      ...tableRow(0.695, [{ x: 0.07, tokens: ["Coal"] }, { x: 0.30, tokens: ["50.6"] }, { x: 0.39, tokens: ["30.0"] }]),
      ...tableRow(0.72, [{ x: 0.07, tokens: ["Maize"] }, { x: 0.30, tokens: ["29.8"] }, { x: 0.39, tokens: ["17.6"] }]),

      // Right column: TWO separate tables with same generic title but second has its own period header ("As of December 31, 2022")
      ...proseLine(0.11, 0.53, ["As", "of", "December", "31,", "2023"]),
      ...tableRow(0.135, [{ x: 0.53, tokens: ["Commercial"] }, { x: 0.77, tokens: ["410"] }, { x: 0.86, tokens: ["380"] }]),
      ...tableRow(0.16, [{ x: 0.53, tokens: ["Consumer"] }, { x: 0.77, tokens: ["220"] }, { x: 0.86, tokens: ["210"] }]),
      ...proseLine(0.24, 0.53, ["As", "of", "December", "31,", "2022"]),
      ...tableRow(0.265, [{ x: 0.53, tokens: ["Commercial"] }, { x: 0.77, tokens: ["390"] }, { x: 0.86, tokens: ["350"] }]),
      ...tableRow(0.29, [{ x: 0.53, tokens: ["Consumer"] }, { x: 0.77, tokens: ["205"] }, { x: 0.86, tokens: ["195"] }]),

      // Right column lower: Exact duplicate box detection (same area, missed by filterNestedTables)
      ...tableRow(0.55, [{ x: 0.53, tokens: ["Allowance"] }, { x: 0.77, tokens: ["500"] }, { x: 0.86, tokens: ["480"] }]),
      ...tableRow(0.575, [{ x: 0.53, tokens: ["Charge-offs"] }, { x: 0.77, tokens: ["120"] }, { x: 0.86, tokens: ["110"] }]),
    ]

    const items: DetectedItem[] = [
      makeTable({
        title: "Corporate equities",
        title_printed: false,
        summary: "Equities rollforward.",
        key_figures: ["$199M"],
        box_2d: [100, 60, 215, 460],
      }),
      makeTable({
        title: "Investments",
        title_printed: false,
        summary: "Investments rollforward.",
        key_figures: ["$949M"],
        box_2d: [233, 60, 332, 460],
      }),
      makeTable({
        title: "Investment securities—AFS",
        title_printed: true,
        summary: "AFS rollforward.",
        key_figures: ["$75M"],
        box_2d: [340, 60, 440, 460],
      }),
      makeTable({
        title: "ANNEX TABLE SF1.1.A Top consumers",
        title_printed: true,
        box_2d: [550, 60, 650, 460],
      }),
      makeTable({
        title: "ANNEX TABLE SF1.1.B Top producers",
        title_printed: true,
        box_2d: [660, 60, 760, 460],
      }),
      makeTable({
        title: "Commercial and industrial",
        title_printed: true,
        box_2d: [100, 520, 225, 920],
      }),
      makeTable({
        title: "Commercial and industrial",
        title_printed: true,
        box_2d: [232, 520, 340, 920],
      }),
      makeTable({
        title: "Allowance for loan losses",
        title_printed: false,
        box_2d: [540, 520, 630, 920],
      }),
      makeTable({
        title: "Allowance for loan losses",
        title_printed: false,
        box_2d: [540, 520, 630, 920],
      }),
    ]

    const res = mergeSplitTables(items, words)
    expect(res.merged).toBe(3)
    expect(res.items).toHaveLength(6)

    const mergedRollforward = res.items.find((item) => item.title === "Corporate equities")
    expect(mergedRollforward?.box_2d).toEqual([100, 60, 440, 460])
    expect(mergedRollforward?.summary).toContain("Investments")
    expect(mergedRollforward?.summary).toContain("Investment securities—AFS")
    expect(mergedRollforward?.key_figures).toEqual(["$199M", "$949M", "$75M"])

    // Separately titled stacked tables with explicit prefixes stay separate
    expect(res.items.filter((item) => item.title.startsWith("ANNEX TABLE"))).toHaveLength(2)
    // Two tables with their own period headers stay separate
    expect(res.items.filter((item) => item.title === "Commercial and industrial")).toHaveLength(2)
    // Exact duplicate boxes collapsed to one
    expect(res.items.filter((item) => item.title === "Allowance for loan losses")).toHaveLength(1)
  })

  it("w09k: mergeSplitTables does not merge full-page fallback boxes or tables separated by intervening prose/notes", () => {
    const words: PageWordBox[] = [
      ...tableRow(0.12, [{ x: 0.07, tokens: ["Loans"] }, { x: 0.35, tokens: ["100"] }, { x: 0.43, tokens: ["90"] }]),
      ...tableRow(0.145, [{ x: 0.07, tokens: ["Deposits"] }, { x: 0.35, tokens: ["200"] }, { x: 0.43, tokens: ["190"] }]),
      // Intervening source note between the two boxes
      ...proseLine(0.21, 0.07, ["Source:", "Company", "filings", "as", "of", "year-end."]),
      ...tableRow(0.24, [{ x: 0.07, tokens: ["Equity"] }, { x: 0.35, tokens: ["50"] }, { x: 0.43, tokens: ["45"] }]),
      ...tableRow(0.265, [{ x: 0.07, tokens: ["Debt"] }, { x: 0.35, tokens: ["80"] }, { x: 0.43, tokens: ["75"] }]),
    ]

    const separated = mergeSplitTables(
      [
        makeTable({ title: "Balance sheet", box_2d: [100, 60, 200, 480] }),
        makeTable({ title: "Balance sheet", title_printed: false, box_2d: [220, 60, 300, 480] }),
      ],
      words,
    )
    expect(separated.merged).toBe(0)
    expect(separated.items).toHaveLength(2)

    const fullPagePair = mergeSplitTables(
      [
        makeTable({ title: "Table A", box_2d: [0, 0, 1000, 1000] }),
        makeTable({ title: "Table B", box_2d: [0, 0, 1000, 1000] }),
      ],
      words,
    )
    expect(fullPagePair.merged).toBe(0)
    expect(fullPagePair.items).toHaveLength(2)
  })

  it("w09k: refineStage1Tables merges 1-row bottom slices before prose filtering and drops split TOCs after merging", () => {
    const words: PageWordBox[] = [
      // Real table with a 1-row bottom slice ("Net income") that would have only 1 multi-col line alone
      ...tableRow(0.12, [{ x: 0.07, tokens: ["Revenue"] }, { x: 0.32, tokens: ["1,000"] }, { x: 0.41, tokens: ["900"] }]),
      ...tableRow(0.145, [{ x: 0.07, tokens: ["Expense"] }, { x: 0.32, tokens: ["700"] }, { x: 0.41, tokens: ["650"] }]),
      ...tableRow(0.195, [{ x: 0.07, tokens: ["Net", "income"] }, { x: 0.32, tokens: ["300"] }, { x: 0.41, tokens: ["250"] }]),
      // Split TOC in lower half: two contiguous sections with monotonic page numbers
      ...tableRow(0.52, [{ x: 0.07, tokens: ["OPERATIONAL", "RISK"] }, { x: 0.87, tokens: ["118"] }]),
      ...tableRow(0.545, [{ x: 0.07, tokens: ["Cybersecurity", "Risk"] }, { x: 0.87, tokens: ["118"] }]),
      ...tableRow(0.585, [{ x: 0.07, tokens: ["REPUTATION", "RISK"] }, { x: 0.87, tokens: ["122"] }]),
      ...tableRow(0.61, [{ x: 0.07, tokens: ["STRATEGIC", "RISK"] }, { x: 0.87, tokens: ["122"] }]),
    ]

    const res = refineStage1Tables(
      [
        makeTable({ title: "Income Summary", box_2d: [100, 60, 185, 480] }),
        makeTable({ title: "Net income", title_printed: false, box_2d: [190, 60, 220, 480] }),
        makeTable({ title: "OPERATIONAL RISK", box_2d: [510, 60, 570, 920] }),
        makeTable({ title: "REPUTATION RISK", box_2d: [575, 60, 635, 920] }),
      ],
      words,
    )

    expect(res.dropped).toBe(3)
    expect(res.items).toHaveLength(1)
    expect(res.items[0].title).toBe("Income Summary")
    expect(res.items[0].box_2d).toEqual([100, 60, 220, 480])
    expect(res.items[0].summary).toContain("Net income")
  })
})
