import { describe, expect, it } from "vitest"

import { parseNumber, scaledValue } from "../../../core/domain/extraction/numbers"
import { parseUnitNote } from "../../../core/domain/extraction/units"

type Case = readonly [label: string, text: string, value: number | null, sign: "pos" | "neg" | "zero" | "na", unit: string | null, scale?: number]

// Columns: printed text, parsed value (as printed, before scale), sign, unit symbol, unit scale.
const CASES: readonly Case[] = [
  ["parentheses with thousands and decimals", "(1,234.5)", -1234.5, "neg", null],
  ["parentheses are negative, never positive", "(100)", -100, "neg", null],
  ["unicode minus", "−100", -100, "neg", null],
  ["ascii hyphen minus", "-100", -100, "neg", null],
  ["en dash minus", "–100", -100, "neg", null],
  ["trailing minus", "100-", -100, "neg", null],
  ["CR suffix is a credit, negative", "100 CR", -100, "neg", null],
  ["DR suffix is a debit, positive", "100 DR", 100, "pos", null],
  ["basis points", "12 bp", 12, "pos", "bp"],
  ["basis points plural", "-25 bps", -25, "neg", "bp"],
  ["not meaningful", "n.m.", null, "na", null],
  ["not available", "n.a.", null, "na", null],
  ["em dash placeholder", "—", null, "na", null],
  ["en dash placeholder", "–", null, "na", null],
  ["dollar with space and bn", "$ 3.2 bn", 3.2, "pos", "$", 1e9],
  ["dollar billion word", "$3.2 billion", 3.2, "pos", "$", 1e9],
  ["million suffix m", "45m", 45, "pos", "", 1e6],
  ["million word", "45 million", 45, "pos", "", 1e6],
  ["thousand suffix k", "12.5k", 12.5, "pos", "", 1e3],
  ["trillion tn", "1.1 tn", 1.1, "pos", "", 1e12],
  ["percent", "4.2%", 4.2, "pos", "%"],
  ["negative percent in parentheses", "(4.2%)", -4.2, "neg", "%"],
  ["explicit plus percent", "+3.1%", 3.1, "pos", "%"],
  ["zero", "0", 0, "zero", null],
  ["negative zero is zero", "-0.0", 0, "zero", null],
  ["thousands separator", "1,234", 1234, "pos", null],
  ["euro prefix", "€1,234", 1234, "pos", "€"],
  ["pound prefix negative", "-£12", -12, "neg", "£"],
  ["US dollar prefix", "US$ 5", 5, "pos", "$"],
  ["multiple x", "1.5x", 1.5, "pos", "x"],
  ["footnote star stripped", "1,234*", 1234, "pos", null],
  ["blank", "  ", null, "na", null],
  ["words only", "Revenue", null, "na", null],
  // Ported sign and currency cases of d816987:lib/ingest/check.ts:105-127 (blame-checked 100 % owner).
  ["ported: $-5 is negative", "$-5", -5, "neg", "$"],
  ["ported: -$5 is negative", "-$5", -5, "neg", "$"],
  ["ported: $−5 with unicode minus is negative", "$−5", -5, "neg", "$"],
  ["ported: €−3.2 is negative", "€−3.2", -3.2, "neg", "€"],
  ["ported: −4.2% is negative", "−4.2%", -4.2, "neg", "%"],
  ["ported: -2.15 keeps every digit", "-2.15", -2.15, "neg", null],
  ["ported: 12.1% is not 2.1%", "12.1%", 12.1, "pos", "%"],
  ["ported: a range 5-10 is not a number", "5-10", null, "na", null],
  ["ported: a year range 2020-2024 is not negative", "2020-2024", null, "na", null],
  ["ported: mid-2018 is not -2018", "mid-2018", null, "na", null],
  ["ported: Sep-17 is not -17", "Sep-17", null, "na", null],
  ["ported: currency range $5-$10 is not a number", "$5-$10", null, "na", null],
]

describe("extraction/numbers", () => {
  it("AC-61: the number parser handles ≥ 40 table-driven cases and (100) never equals +100", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40)
    for (const [label, text, value, sign, unit, scale] of CASES) {
      const parsed = parseNumber(text)
      expect({ label, value: parsed.value, sign: parsed.sign }).toEqual({ label, value, sign })
      expect({ label, unit: parsed.unit?.symbol ?? null }).toEqual({ label, unit })
      if (scale !== undefined) expect({ label, scale: parsed.unit?.scale }).toEqual({ label, scale })
    }
    expect(parseNumber("(100)").value).not.toBe(100)
    expect(scaledValue(parseNumber("$ 3.2 bn"))).toBe(3.2e9)
    expect(parseNumber("2.3e").estimate).toBe(true)
    expect(parseNumber("€1,234").unit?.currency).toBe("EUR")
  })

  it("AC-61: scale words in a caption give the unit every cell inherits", () => {
    expect(parseUnitNote("In millions of dollars")).toEqual({ symbol: "$", scale: 1e6, currency: "USD", kind: "currency" })
    expect(parseUnitNote("(billions of euros)")).toEqual({ symbol: "€", scale: 1e9, currency: "EUR", kind: "currency" })
    expect(parseUnitNote("Percent")).toEqual({ symbol: "%", scale: 1, kind: "percent" })
    expect(parseUnitNote("basis points")).toEqual({ symbol: "bp", scale: 1, kind: "bp" })
    expect(parseUnitNote("Index, 2015 = 100")).toEqual({ symbol: "index", scale: 1, kind: "index" })
    expect(parseUnitNote("Revenue by region")).toBeNull()
  })
})
