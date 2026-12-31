import type { CanonicalUnit } from "../canonical/page.schema"

export interface ParsedNumber {
  readonly value: number | null
  readonly sign: "pos" | "neg" | "zero" | "na"
  readonly unit: CanonicalUnit | null
  readonly estimate: boolean
}

const NOT_A_NUMBER: ParsedNumber = { value: null, sign: "na", unit: null, estimate: false }

const CURRENCIES: Readonly<Record<string, { readonly symbol: string; readonly currency: string }>> = {
  "US$": { symbol: "$", currency: "USD" },
  $: { symbol: "$", currency: "USD" },
  "C$": { symbol: "C$", currency: "CAD" },
  "A$": { symbol: "A$", currency: "AUD" },
  "HK$": { symbol: "HK$", currency: "HKD" },
  "€": { symbol: "€", currency: "EUR" },
  "£": { symbol: "£", currency: "GBP" },
  "¥": { symbol: "¥", currency: "JPY" },
}

const SCALES: Readonly<Record<string, CanonicalUnit["scale"]>> = {
  k: 1e3, thousand: 1e3,
  m: 1e6, mn: 1e6, mm: 1e6, million: 1e6,
  b: 1e9, bn: 1e9, billion: 1e9,
  t: 1e12, tn: 1e12, trillion: 1e12,
}

const KIND_SUFFIXES: Readonly<Record<string, CanonicalUnit>> = {
  "%": { symbol: "%", scale: 1, kind: "percent" },
  bp: { symbol: "bp", scale: 1, kind: "bp" },
  bps: { symbol: "bp", scale: 1, kind: "bp" },
  x: { symbol: "x", scale: 1, kind: "ratio" },
}

const MINUS = "[-−–]"
const NUMBER_RE = new RegExp(
  `^(?<s1>${MINUS}|\\+)?\\s*(?<cur>US\\$|HK\\$|C\\$|A\\$|\\$|€|£|¥)?\\s*(?<s2>${MINUS}|\\+)?\\s*` +
    `(?<num>\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?|\\.\\d+)\\s*` +
    `(?<suffix>%|bps|bp|x|thousand|million|billion|trillion|mn|mm|bn|tn|[kmbt])?\\s*(?<trail>${MINUS})?$`,
  "iu",
)
const PLACEHOLDERS = new Set(["n.m.", "nm", "n.a.", "na", "n/a", "n.s.", "—", "–", "-", "..", "..."])

function unitFor(cur: string | undefined, suffix: string | undefined): CanonicalUnit | null {
  const key = suffix?.toLowerCase()
  const kindUnit = key === undefined ? undefined : KIND_SUFFIXES[key]
  if (kindUnit) return kindUnit
  const scale = key === undefined ? 1 : SCALES[key]
  const currency = cur === undefined ? undefined : CURRENCIES[cur.toUpperCase()]
  if (currency) return { symbol: currency.symbol, scale, currency: currency.currency, kind: "currency" }
  return scale === 1 ? null : { symbol: "", scale, kind: "other" }
}

function signOf(value: number): ParsedNumber["sign"] {
  if (value === 0) return "zero"
  return value < 0 ? "neg" : "pos"
}

// Printed text → signed value, as printed (the unit's scale is kept apart). (100), −100, 100- and 100 CR are negative.
export function parseNumber(text: string): ParsedNumber {
  let body = text.replaceAll("\u00a0", " ").trim().replace(/[*†‡]+$/u, "").trim()
  if (body.length === 0 || PLACEHOLDERS.has(body.toLowerCase())) return NOT_A_NUMBER
  let negative = false
  const estimate = /\d\s?[ep]$/u.test(body)
  if (estimate) body = body.slice(0, -1).trim()
  const ledger = /\s*\b(CR|DR)$/i.exec(body)
  if (ledger) {
    negative = ledger[1].toUpperCase() === "CR"
    body = body.slice(0, ledger.index).trim()
  }
  const paren = /^\((.*)\)$/u.exec(body)
  if (paren) {
    negative = true
    body = paren[1].trim()
  }
  const m = NUMBER_RE.exec(body)
  if (!m?.groups) return NOT_A_NUMBER
  const { s1, cur, s2, num, suffix, trail } = m.groups
  // Unmatched optional groups are undefined at runtime although the group type says string.
  const optionalSigns: readonly (string | undefined)[] = [s1, s2, trail]
  if (optionalSigns.some((s) => s !== undefined && s !== "+")) negative = true
  const magnitude = Number(num.replaceAll(",", ""))
  const value = negative && magnitude !== 0 ? -magnitude : magnitude
  return { value, sign: signOf(value), unit: unitFor(cur, suffix), estimate }
}

export function scaledValue(parsed: ParsedNumber): number | null {
  return parsed.value === null ? null : parsed.value * (parsed.unit?.scale ?? 1)
}
