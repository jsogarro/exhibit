import type { CanonicalUnit } from "../canonical/page.schema"

const SCALE_WORDS: readonly (readonly [RegExp, CanonicalUnit["scale"]])[] = [
  [/\bthousands?\b/, 1e3], [/\bmillions?\b/, 1e6], [/\bbillions?\b/, 1e9], [/\btrillions?\b/, 1e12],
]
const CURRENCY_WORDS: readonly (readonly [RegExp, string, string])[] = [
  [/\bdollars?\b|\busd\b|\$/, "$", "USD"],
  [/\beuros?\b|\beur\b|€/, "€", "EUR"],
  [/\bpounds?\b|\bgbp\b|£/, "£", "GBP"],
  [/\byen\b|\bjpy\b|¥/, "¥", "JPY"],
]

// A caption or header unit note ("In millions of dollars") → the unit cells under it inherit.
export function parseUnitNote(text: string): CanonicalUnit | null {
  const t = text.toLowerCase()
  const scale = SCALE_WORDS.find(([re]) => re.test(t))?.[1] ?? 1
  const currency = CURRENCY_WORDS.find(([re]) => re.test(t))
  if (currency) return { symbol: currency[1], scale, currency: currency[2], kind: "currency" }
  if (/\bbasis points?\b|\bbps?\b/.test(t)) return { symbol: "bp", scale: 1, kind: "bp" }
  if (/\bper ?cent\b|%/.test(t)) return { symbol: "%", scale: 1, kind: "percent" }
  if (/\bindex\b/.test(t)) return { symbol: "index", scale: 1, kind: "index" }
  return scale === 1 ? null : { symbol: "", scale, kind: "count" }
}
