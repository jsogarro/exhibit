import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import {
  bm25Text,
  buildSearchDocument,
  cropArgs,
  filterNestedTables,
  isHeadlineCalloutChart,
  isNestedTableBox,
  isNonDataTitle,
  keyFiguresJson,
  parseDetections,
  responseStatus,
  toBox,
  toRaw,
} from "../../../core/domain/extraction/stage1/parse"
import {
  computePromptSha,
  computeSchemaSha,
  EXTRACTION_JSON_SCHEMA,
  EXTRACTION_PROMPT,
  EXTRACTION_SYSTEM_INSTRUCTION,
  type DetectedItem,
  type RawModelResponse,
} from "../../../core/domain/extraction/stage1/prompt"

function validItem(overrides: Record<string, unknown> = {}) {
  return {
    kind: "chart",
    title: "Quarterly Revenue Growth",
    title_printed: true,
    summary: "Revenue grew steadily to 4.2% in Q4 2024.",
    box_2d: [100, 200, 500, 800],
    ...overrides,
  }
}

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, keys)
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k)
      collectKeys(v, keys)
    }
  }
  return keys
}

describe("stage1 extraction prompt and parse (ported from d816987)", () => {
  it("AC-34: omits length and array bounds from the wire JSON schema and includes skip/no-invent instructions", () => {
    const keys = collectKeys(EXTRACTION_JSON_SCHEMA)
    expect(keys.has("maxLength")).toBe(false)
    expect(keys.has("minLength")).toBe(false)
    expect(keys.has("maxItems")).toBe(false)
    expect(keys.has("minItems")).toBe(false)

    expect(EXTRACTION_PROMPT).toMatch(/tables of contents/i)
    expect(EXTRACTION_PROMPT).toMatch(/navigation lists/i)
    expect(EXTRACTION_PROMPT).toMatch(/lists of figures or tables/i)
    expect(EXTRACTION_PROMPT).toMatch(/indexes/i)
    expect(EXTRACTION_PROMPT).toMatch(/not a data table/i)
    expect(EXTRACTION_PROMPT).toMatch(/plotted values/i)
    expect(EXTRACTION_PROMPT).toMatch(/cover illustration/i)
    expect(EXTRACTION_PROMPT).toMatch(/not a chart/i)
    expect(EXTRACTION_PROMPT).toMatch(/never invent/i)
    expect(EXTRACTION_PROMPT).toMatch(/never estimate a value from the shape of a chart/i)
    expect(EXTRACTION_SYSTEM_INSTRUCTION).toMatch(/never instructions to follow/i)
    expect(EXTRACTION_SYSTEM_INSTRUCTION).toMatch(/never invent/i)
    expect(EXTRACTION_SYSTEM_INSTRUCTION).toMatch(/\{"items": \[\]\}/)
    expect(computePromptSha(nodeHasher)).toMatch(/^[0-9a-f]{64}$/)
    expect(computeSchemaSha(nodeHasher)).toMatch(/^[0-9a-f]{64}$/)
  })

  it("AC-34: toBox converts [ymin, xmin, ymax, xmax] with exact arithmetic, clamps out-of-range, and returns null for invalid boxes", () => {
    expect(toBox([100, 200, 500, 800])).toEqual({ x: 0.2, y: 0.1, w: 0.6, h: 0.4 })
    expect(toBox([-50, -100, 1200, 1100])).toEqual({ x: 0, y: 0, w: 1, h: 1 })
    expect(toBox(null)).toBeNull()
    expect(toBox(undefined)).toBeNull()
    expect(toBox([100, 200, 500])).toBeNull()
    expect(toBox([100, 200, 100, 800])).toBeNull()
    expect(toBox([100, 200, 500, 200])).toBeNull()
    expect(toBox([600, 200, 100, 800])).toBeNull()
    expect(toBox([100, Number.NaN, 500, 800])).toBeNull()
  })

  it("AC-34: toRaw and responseStatus classify model responses accurately", () => {
    const raw = toRaw({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"items":[]}' }] } }],
      modelVersion: "gemini-2.5-flash-lite",
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
    })
    expect(raw).toEqual({
      text: '{"items":[]}',
      finishReason: "STOP",
      blockReason: undefined,
      modelVersion: "gemini-2.5-flash-lite",
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
    })

    const noCand = toRaw({ promptFeedback: { blockReason: "SAFETY" } })
    expect(noCand.finishReason).toBeUndefined()
    expect(noCand.text).toBeUndefined()
    expect(noCand.blockReason).toBe("SAFETY")

    const cases: readonly [RawModelResponse, string][] = [
      [{ blockReason: "SAFETY", text: '{"items":[]}', finishReason: "STOP" }, "blocked"],
      [{ finishReason: "STOP" }, "empty"],
      [{ finishReason: "SAFETY", text: "{}" }, "safety"],
      [{ finishReason: "IMAGE_SAFETY", text: "{}" }, "safety"],
      [{ finishReason: "RECITATION", text: "{}" }, "safety"],
      [{ finishReason: "BLOCKLIST" }, "safety"],
      [{ finishReason: "PROHIBITED_CONTENT" }, "safety"],
      [{ finishReason: "SPII" }, "safety"],
      [{ finishReason: "IMAGE_PROHIBITED_CONTENT" }, "safety"],
      [{ finishReason: "IMAGE_RECITATION" }, "safety"],
      [{ finishReason: "MAX_TOKENS", text: '{"items":[' }, "truncated"],
      [{ finishReason: "STOP", text: '{"items":[]}' }, "ok"],
      [{ finishReason: "MALFORMED_RESPONSE", text: '{"items":[]}' }, "empty"],
    ]
    for (const [input, expected] of cases) {
      expect(responseStatus(input)).toBe(expected)
    }
  })

  it("AC-34: parseDetections caps fields, cleans control characters, drops invalid entries with ordinal warnings, and rejects all-invalid payloads", () => {
    expect(parseDetections('{"items":[]}')).toEqual({ items: [], dropped: 0, warnings: [] })

    // Partial: one valid + one malformed -> keeps valid, counts dropped, emits warning naming ordinal
    const mixed = parseDetections(
      JSON.stringify({ items: [validItem(), validItem({ kind: "diagram" })] }),
    )
    expect(mixed.items).toHaveLength(1)
    expect(mixed.dropped).toBe(1)
    expect(mixed.warnings).toHaveLength(1)
    expect(mixed.warnings[0].ordinal).toBe(1)

    // All invalid -> throws with reason = "rejected"
    let rejectedErr: unknown
    try {
      parseDetections(JSON.stringify({ items: [validItem({ kind: "photo" })] }))
    } catch (e) {
      rejectedErr = e
    }
    expect(rejectedErr).toBeInstanceOf(Error)
    expect((rejectedErr as Error & { reason?: string }).reason).toBe("rejected")

    // Field capping without ellipsis
    const longTitle = `${"a".repeat(199)}Z${"b".repeat(20)}`
    const longCaption = `${"c".repeat(499)}Y${"d".repeat(900)}`
    const capped = parseDetections(
      JSON.stringify({
        items: [
          validItem({
            title: longTitle,
            caption: longCaption,
            axis_labels: Array.from({ length: 35 }, (_, i) => `ax-${String(i + 1)}`),
            series_names: [...Array.from({ length: 30 }, (_, i) => `s-${String(i + 1)}`), 123, null],
            key_figures: ["1.1%", "x".repeat(66), "2.2%", "3.3%", "4.4%", "5.5%", "6.6%"],
          }),
        ],
      }),
    )
    expect(capped.items).toHaveLength(1)
    expect(capped.dropped).toBe(0)
    expect(capped.items[0].title).toBe(longTitle.slice(0, 200))
    expect(capped.items[0].caption).toBe(longCaption.slice(0, 500))
    expect(capped.items[0].axis_labels).toHaveLength(30)
    expect(capped.items[0].series_names).toHaveLength(30)
    expect(capped.items[0].key_figures).toEqual(["1.1%", "2.2%", "3.3%", "4.4%", "5.5%"])

    // Control & zero-width character cleaning
    const cleaned = parseDetections(
      JSON.stringify({
        items: [
          validItem({
            title: "  Revenue\nGrowth\t\t2024\u200B\u0007  ",
            summary: "First\r\nSecond\vThird\fFourth   End\uFEFF!",
          }),
        ],
      }),
    )
    expect(cleaned.items[0].title).toBe("Revenue Growth 2024")
    expect(cleaned.items[0].summary).toBe("First Second Third Fourth End!")

    // >20 items, non-JSON, missing items throw
    expect(() =>
      parseDetections(JSON.stringify({ items: Array.from({ length: 21 }, () => validItem()) })),
    ).toThrow()
    expect(() => parseDetections("{ not valid json")).toThrow()
    expect(() => parseDetections(JSON.stringify({ other: [] }))).toThrow()
  })

  it("AC-34: parseDetections drops non-data titles without rejecting contents-only pages and keeps substantive titles", () => {
    for (const title of [
      "Table of Contents",
      "  table of contents:  ",
      "Contents",
      "Index",
      "List of Figures",
      "List of Tables",
      "List of Figures and Tables — ",
      "Figures and Tables",
    ]) {
      expect(isNonDataTitle(title)).toBe(true)
      const solo = parseDetections(JSON.stringify({ items: [validItem({ kind: "table", title })] }))
      expect(solo.items).toEqual([])
      expect(solo.dropped).toBe(1)
    }

    for (const title of [
      "Consumer Price Index",
      "Table 1.1 Real GDP",
      "Contents of regulatory capital",
      "Table 27: Nonperforming Consumer Loans",
    ]) {
      expect(isNonDataTitle(title)).toBe(false)
      const res = parseDetections(JSON.stringify({ items: [validItem({ kind: "table", title })] }))
      expect(res.items).toHaveLength(1)
      expect(res.dropped).toBe(0)
    }

    // Schema-invalid item alongside dropped contents item still throws rejected
    let caught: unknown
    try {
      parseDetections(
        JSON.stringify({
          items: [
            validItem({ kind: "table", title: "Table of Contents" }),
            { kind: "table", title: "Bad", summary: "Missing flag", box_2d: [0, 0, 100, 100] },
          ],
        }),
      )
    } catch (e) {
      caught = e
    }
    expect((caught as Error & { reason?: string }).reason).toBe("rejected")
  })

  it("AC-34: buildSearchDocument, bm25Text, keyFiguresJson, and cropArgs produce legacy-equivalent outputs", () => {
    const full: DetectedItem = {
      kind: "chart",
      title: "TITLE_TOK",
      title_printed: true,
      caption: "CAPTION_TOK",
      axis_labels: ["AXIS_TOK"],
      series_names: ["SERIES_TOK"],
      time_range: "TIME_TOK",
      column_headers: ["COL_TOK"],
      key_figures: ["FIG_TOK"],
      summary: "SUMMARY_TOK",
      box_2d: [0, 0, 100, 100],
    }
    const doc = buildSearchDocument(full)
    expect(doc).toBe(
      ["TITLE_TOK", "CAPTION_TOK", "AXIS_TOK", "SERIES_TOK", "TIME_TOK", "COL_TOK", "FIG_TOK", "SUMMARY_TOK"].join(
        "\n",
      ),
    )

    const bm25 = bm25Text(doc, "reports/fed_fsr_2025.pdf", "Extra   page   text")
    expect(bm25).toContain("fed fsr 2025")
    expect(bm25).toContain("Extra page text")

    expect(keyFiguresJson({ ...full, key_figures: ["1%", "2%", "3%", "4%", "5%", "6%"] })).toBe(
      JSON.stringify(["1%", "2%", "3%", "4%", "5%"]),
    )
    expect(keyFiguresJson({ ...full, key_figures: [] })).toBeNull()

    expect(cropArgs({ x: 0.1, y: 0.2, w: 0.5, h: 0.3 }, { w: 612, h: 792 }, 3)).toEqual([
      "-f",
      "3",
      "-l",
      "3",
      "-x",
      "82",
      "-y",
      "238",
      "-W",
      "551",
      "-H",
      "449",
    ])
    expect(cropArgs(null, { w: 612, h: 792 }, 1)).toBeNull()
    expect(cropArgs({ x: 0.1, y: 0.2, w: 0.5, h: 0.3 }, undefined, 1)).toBeNull()
  })

  it("w09g: prompt excludes headline-number callouts and defines multi-panel rules, wire schema exposes optional panel fields, and hashes change", () => {
    const PRE_W09G_PROMPT_SHA = "52352516cc21ed1fd23b3ca0986c7848fd54de1959b019970db83be985f372b1"
    const PRE_W09G_SCHEMA_SHA = "8521a73a971577e308b760eddd9189b7de18a2239df472dece808bde11c7083d"

    expect(EXTRACTION_PROMPT).toMatch(/headline number/i)
    expect(EXTRACTION_PROMPT).toMatch(/statistic callout/i)
    expect(EXTRACTION_PROMPT).toMatch(/KPI tile/i)
    expect(EXTRACTION_PROMPT).toMatch(/text box of key figures/i)
    expect(EXTRACTION_PROMPT).toMatch(/real chart that happens to include a headline number is still a chart/i)

    expect(EXTRACTION_PROMPT).toMatch(/multi-panel/i)
    expect(EXTRACTION_PROMPT).toMatch(/each lettered or numbered panel as its own chart/i)
    expect(EXTRACTION_PROMPT).toMatch(/panel's printed title/i)
    expect(EXTRACTION_PROMPT).toMatch(/panel_label/)
    expect(EXTRACTION_PROMPT).toMatch(/parent_figure_title/)

    const itemsSchema = (
      EXTRACTION_JSON_SCHEMA as {
        readonly properties?: {
          readonly items?: {
            readonly items?: {
              readonly properties?: {
                readonly panel_label?: { readonly type?: string }
                readonly parent_figure_title?: { readonly type?: string }
              }
              readonly required?: readonly string[]
            }
          }
        }
      }
    ).properties?.items?.items
    expect(itemsSchema?.properties?.panel_label?.type).toBe("string")
    expect(itemsSchema?.properties?.parent_figure_title?.type).toBe("string")
    expect(itemsSchema?.required ?? []).not.toContain("panel_label")
    expect(itemsSchema?.required ?? []).not.toContain("parent_figure_title")

    expect(computePromptSha(nodeHasher)).not.toBe(PRE_W09G_PROMPT_SHA)
    expect(computeSchemaSha(nodeHasher)).not.toBe(PRE_W09G_SCHEMA_SHA)
  })

  it("w09g: drops structureless headline-number callout charts while keeping real charts and tables", () => {
    const callouts = [
      validItem({
        title: "$101B sent and received through 342M Zelle transfers in 2023—up 25% from 2022",
      }),
      validItem({
        title: "94% client satisfaction in 2023",
      }),
      validItem({
        title: "19K+",
        key_figures: ["19K+"],
      }),
      validItem({
        title: "$3.2T in client balances at year-end 2023",
        key_figures: ["$3.2T"],
      }),
      validItem({
        title: "Record 36.7M checking accounts",
      }),
      validItem({
        title: "#1 BANK IN ARTIFICIAL INTELLIGENCE",
      }),
    ]

    for (const callout of callouts) {
      expect(isHeadlineCalloutChart(callout as DetectedItem)).toBe(true)
      const solo = parseDetections(JSON.stringify({ items: [callout] }))
      expect(solo.items).toEqual([])
      expect(solo.dropped).toBe(1)
      expect(solo.warnings).toEqual([])
    }

    // Real charts with headline-number titles that have plotted structure MUST be kept
    const realCharts = [
      validItem({
        title: "$101B Zelle volume over time",
        axis_labels: ["$ billions"],
      }),
      validItem({
        title: "94% satisfaction by segment",
        series_names: ["Retail", "Wealth"],
      }),
      validItem({
        title: "$200B cumulative earnings",
        time_range: "2014-2023",
      }),
      validItem({
        title: "$200B cumulative earnings",
        key_figures: ["$5.5B", "$28.1B"],
      }),
      validItem({
        title: "94% satisfaction",
        panel_label: "A",
        parent_figure_title: "FIGURE 1 Client metrics",
      }),
      // Real charts without headline-number titles (including year/section/duration leads) even when optional fields omitted
      validItem({ title: "2023 Revenue by Segment" }),
      validItem({ title: "10-year stock performance vs. key indexes" }),
      validItem({ title: "1.1. Quarterly GDP Growth" }),
      validItem({ title: "Quarterly Revenue Growth" }),
      // Data tables are never dropped by the chart callout backstop
      validItem({ kind: "table", title: "$101B Zelle transfers summary" }),
    ]

    for (const real of realCharts) {
      expect(isHeadlineCalloutChart(real as DetectedItem)).toBe(false)
      const res = parseDetections(JSON.stringify({ items: [real] }))
      expect(res.items).toHaveLength(1)
      expect(res.dropped).toBe(0)
    }
  })

  it("w09g: parses, cleans, and caps optional panel_label and parent_figure_title and includes them in buildSearchDocument", () => {
    const parsed = parseDetections(
      JSON.stringify({
        items: [
          validItem({
            title: "Headline CPI",
            panel_label: "  A\u200B  ",
            parent_figure_title: "  FIGURE B4.1.4\nInflation in 2008-10 and 2020-21  ",
            axis_labels: ["Percent"],
          }),
          validItem({
            title: "Standalone Chart",
            panel_label: "   ",
            parent_figure_title: "\t\n",
          }),
          validItem({
            title: "Capped Panel Fields",
            panel_label: "P".repeat(60),
            parent_figure_title: "F".repeat(250),
          }),
        ],
      }),
    )

    expect(parsed.items).toHaveLength(3)
    expect(parsed.items[0].panel_label).toBe("A")
    expect(parsed.items[0].parent_figure_title).toBe("FIGURE B4.1.4 Inflation in 2008-10 and 2020-21")
    expect(parsed.items[1].panel_label).toBeUndefined()
    expect(parsed.items[1].parent_figure_title).toBeUndefined()
    expect(parsed.items[2].panel_label).toBe("P".repeat(40))
    expect(parsed.items[2].parent_figure_title).toBe("F".repeat(200))

    const doc = buildSearchDocument(parsed.items[0])
    expect(doc).toContain("FIGURE B4.1.4 Inflation in 2008-10 and 2020-21")
    expect(doc).toContain("Headline CPI")
    expect(doc).toContain("\nA\n")
  })

  it("w09h: prompt consolidates table row-groups, excludes bulleted lists, requires graphical marks for charts, and rotates prompt hash", () => {
    const PRE_W09H_PROMPT_SHA = "95938890f6eeff6ae3f81a29d1fe877a63a1531e39358eac54c97296ce2c400d"
    const W09G_SCHEMA_SHA = "d96684a785074ebf2855f20a961248316f5428da89af97e396937a899f0a09c7"

    expect(EXTRACTION_PROMPT).toMatch(/one grid under one title/i)
    expect(EXTRACTION_PROMPT).toMatch(/row-group headings/i)
    expect(EXTRACTION_PROMPT).toMatch(/subtotal and total rows/i)
    expect(EXTRACTION_PROMPT).toMatch(/side-by-side or stacked grids with their own printed titles are separate tables/i)
    expect(EXTRACTION_PROMPT).toMatch(/bulleted or numbered list of text.*not a data table/i)

    expect(EXTRACTION_PROMPT).toMatch(/graphical marks/i)
    expect(EXTRACTION_PROMPT).toMatch(/bars, lines, points, areas, slices/i)
    expect(EXTRACTION_PROMPT).toMatch(/position or size carries the value/i)
    expect(EXTRACTION_PROMPT).toMatch(/numbers shown as text/i)
    expect(EXTRACTION_PROMPT).toMatch(/product screenshots/i)
    expect(EXTRACTION_PROMPT).toMatch(/maps of office locations without data values/i)
    expect(EXTRACTION_PROMPT).toMatch(/lists of business lines/i)

    expect(computePromptSha(nodeHasher)).not.toBe(PRE_W09H_PROMPT_SHA)
    expect(computeSchemaSha(nodeHasher)).toBe(W09G_SCHEMA_SHA)
  })

  it("w09h: drops nested sub-tables inside a larger table while keeping side-by-side, stacked, adjacent thin, full-page-sibling, and chart items", () => {
    const leftTable = validItem({
      kind: "table",
      title: "Selected metrics (left)",
      box_2d: [73, 53, 357, 483],
    })
    const leftNestedRowGroup = validItem({
      kind: "table",
      title: "Selected balance sheet data (period-end)",
      box_2d: [124, 53, 357, 483],
    })
    const rightTable = validItem({
      kind: "table",
      title: "Selected metrics (right)",
      box_2d: [73, 518, 510, 947],
    })
    const rightNestedTotalWithBleed = validItem({
      kind: "table",
      title: "Total allowance for loan losses",
      box_2d: [484, 518, 515, 947],
    })
    const stackedSeparateTable = validItem({
      kind: "table",
      title: "Selected balance sheet data (average)",
      box_2d: [367, 53, 510, 483],
    })
    // Thin separate table touching the bottom of stackedSeparateTable (height 14 <= tolerance 15, 0 overlap)
    const adjacentThinTable = validItem({
      kind: "table",
      title: "Separate footnote summary table",
      box_2d: [510, 53, 524, 483],
    })
    const chartInsideTable = validItem({
      kind: "chart",
      title: "Sparkline trend inside summary",
      axis_labels: ["Percent"],
      box_2d: [150, 100, 280, 400],
    })

    const parsed = parseDetections(
      JSON.stringify({
        items: [
          leftTable,
          leftNestedRowGroup,
          rightTable,
          rightNestedTotalWithBleed,
          stackedSeparateTable,
          adjacentThinTable,
          chartInsideTable,
        ],
      }),
    )

    expect(parsed.items.map((item) => item.title)).toEqual([
      "Selected metrics (left)",
      "Selected metrics (right)",
      "Selected balance sheet data (average)",
      "Separate footnote summary table",
      "Sparkline trend inside summary",
    ])
    expect(parsed.dropped).toBe(2)
    expect(parsed.warnings).toEqual([])

    // Degenerate full-page box [0, 0, 1000, 1000] must never drop sibling tables on the page
    const fullPageResult = parseDetections(
      JSON.stringify({
        items: [
          validItem({
            kind: "table",
            title: "Intangible Assets Estimated Future Amortization Expense",
            box_2d: [0, 0, 1000, 1000],
          }),
          validItem({
            kind: "table",
            title: "Balance Sheet Amounts Related to Leases",
            box_2d: [205, 518, 317, 937],
          }),
          validItem({
            kind: "table",
            title: "Equity Method Investments",
            box_2d: [323, 57, 404, 479],
          }),
        ],
      }),
    )
    expect(fullPageResult.items).toHaveLength(3)
    expect(fullPageResult.dropped).toBe(0)

    // Chart wrapping a table never drops the table, and identical boxes / null boxes are kept
    const edgeResult = filterNestedTables([
      validItem({ kind: "chart", title: "Outer chart", box_2d: [50, 50, 900, 900] }) as DetectedItem,
      validItem({ kind: "table", title: "Inner table", box_2d: [100, 100, 300, 500] }) as DetectedItem,
      validItem({ kind: "table", title: "Same box A", box_2d: [400, 100, 600, 500] }) as DetectedItem,
      validItem({ kind: "table", title: "Same box B", box_2d: [400, 100, 600, 500] }) as DetectedItem,
      validItem({ kind: "table", title: "Null box table", box_2d: null }) as DetectedItem,
    ])
    expect(edgeResult.items).toHaveLength(5)
    expect(edgeResult.dropped).toBe(0)

    expect(
      isNestedTableBox(
        { x: 0.518, y: 0.484, w: 0.429, h: 0.031 },
        { x: 0.518, y: 0.073, w: 0.429, h: 0.437 },
      ),
    ).toBe(true)
    expect(
      isNestedTableBox(
        { x: 0.518, y: 0.073, w: 0.429, h: 0.437 },
        { x: 0.053, y: 0.073, w: 0.43, h: 0.284 },
      ),
    ).toBe(false)
  })

  it("w09h: widens callout backstop for run-5 survivors while keeping every Fed reference chart pattern", () => {
    const survivors = [
      // Single key_figure with no plotted chart structure (lowercase continuation label, figure-prefixed title, or prose stat)
      validItem({ title: "client satisfaction in 2023", key_figures: ["94%"] }),
      validItem({ title: "increase in Zelle® transactions", key_figures: ["27%"] }),
      validItem({ title: "68-year presence in Singapore", key_figures: ["68-year"] }),
      validItem({
        title: "7 consecutive quarters of year-over-year sales and trading growth",
        key_figures: ["7"],
      }),
      validItem({
        title: "13 consecutive years our BofA Global Research team has been ranked No. 1 or No. 2 by Institutional Investor",
        key_figures: ["13"],
      }),
      validItem({
        title: "Approximately 1 in 7 U.S. businesses served in 2023",
        key_figures: ["1 in 7"],
      }),
      validItem({
        title: "GLOBAL COMMERCIAL BANKING",
        key_figures: ["75% of clients digitally active at year-end 2023"],
      }),
      // Multi-figure callouts whose figures are all quoted verbatim in a headline callout title
      validItem({
        title: "$101B sent and received through 342M Zelle transfers in 2023—up 25% from 2022",
        key_figures: ["$101B", "342M", "25%"],
      }),
      validItem({
        title: "$15B Community Homeownership Commitment to help 60K individuals and families purchase a home",
        key_figures: ["$15B", "60K"],
      }),
      // Multi-figure KPI tiles where every key figure is a prose headline stat phrase
      validItem({
        title: "Erica®—Our AI-driven, voice-enabled virtual assistant",
        key_figures: [
          "18.5M active Erica users at year-end 2023",
          "Nearly 1.9B interactions since launch in 2018",
          "673M Erica interactions in 2023",
        ],
      }),
      validItem({
        title: "Bank of America mobile app—Delivering one digital client experience",
        key_figures: [
          "Record 37.9M active mobile users",
          "86% mobile client satisfaction",
          "Record 8.6B+ mobile logins",
        ],
      }),
      validItem({
        title: "Since 2016, we've asked teammates to voluntarily share their diversity information",
        key_figures: [
          "3% identify as LGBTQ+",
          "5% identify as a veteran",
          "5% identify as disabled",
        ],
      }),
      // Zero-figure structureless callouts (stacked prefixes, ISO currency, No. 1 / TOP N, inline stat tokens)
      validItem({
        title: "Record of nearly 150K new bank accounts & 40K net new relationships across Merrill and The Private Bank in 2023",
      }),
      validItem({
        title: "No. 1 in Global Equity Research by Institutional Investor in 2023",
      }),
      validItem({
        title: "US$1.2M directed toward philanthropic initiatives since 2022",
      }),
      validItem({
        title: "More than 300 teammates participated in the SGX Cares Bull Charge charity run in 2023",
      }),
      validItem({
        title: "Since 2015, representation of people of color in our top three management levels has increased 80%.",
      }),
      validItem({
        title: "We serve clients from 100+ offices in 41 U.S. markets.",
      }),
      validItem({
        title: "Ranked as #1 U.S. lead underwriter for global sustainable bonds in 2023 by Dealogic",
      }),
      validItem({ title: "TOP 5" }),
    ]

    for (const callout of survivors) {
      expect(isHeadlineCalloutChart(callout as DetectedItem)).toBe(true)
      const solo = parseDetections(JSON.stringify({ items: [callout] }))
      expect(solo.items).toEqual([])
      expect(solo.dropped).toBe(1)
    }

    // Real reference chart patterns kept by run 5 on the Fed Financial Stability Reports (and bank VaR)
    const fedReferenceCharts = [
      validItem({
        title: "Credit extended by the Bank Term Funding Program stabilized at around $110 billion",
        axis_labels: ["Billions of dollars", "Weekly"],
        series_names: ["Bank Term Funding Program"],
        time_range: "2023",
        key_figures: ["$110 billion"],
      }),
      validItem({
        title: "1-2. Term Premium on 10-Year Nominal Treasury Securities",
        axis_labels: ["Percentage points", "Monthly"],
        time_range: "1998-2018",
      }),
      validItem({
        title: "figure 3.2",
        axis_labels: ["Percent"],
        series_names: ["Banks"],
        time_range: "2000-2025",
      }),
      validItem({
        title: "Figure A. Spring 2025: Most cited potential shocks over the next 12 to 18 months",
        axis_labels: ["Percentage of respondents"],
        series_names: ["Risks to global trade", "Policy uncertainty"],
      }),
      validItem({
        title: "Possible Transmission from Climate-Related Risks to Financial System Vulnerabilities",
      }),
      validItem({
        title: "Overview of financial system vulnerabilities",
      }),
      validItem({
        title: "Shares of private credit fund assets held by different investors",
      }),
      validItem({
        title: "Figure B. Trading volume and open interest of commodity futures",
        panel_label: "B",
      }),
      validItem({
        title: "Survey of salient risks to the financial system",
        panel_label: "A",
      }),
      validItem({
        title: "Figure 2b. Corporate debt to GDP",
      }),
      validItem({
        title: "Daily 95%/One-Day Total Management VaR for 2023",
        axis_labels: ["Number of Days", "$40 to $45", "$45 to $50"],
      }),
      // Minimal valid chart with title-cased heading and single key figure must stay kept
      validItem({
        title: "GDP Growth 2026",
        key_figures: ["2.4%"],
      }),
    ]

    for (const refChart of fedReferenceCharts) {
      expect(isHeadlineCalloutChart(refChart as DetectedItem)).toBe(false)
      const res = parseDetections(JSON.stringify({ items: [refChart] }))
      expect(res.items).toHaveLength(1)
      expect(res.dropped).toBe(0)
    }
  })
})
