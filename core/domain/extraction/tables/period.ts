import type { CanonicalPeriod } from "../../canonical/page.schema"

const YEAR_RE = /\b(?:FY\s?)?((?:19|20)\d{2})\b/i
const QUARTER_RE = /\bQ([1-4])\b|\b([1-4])Q\b/i

// Year and quarter read from a cell's header texts, outermost first ("2023" over "Q1" → 2023 Q1).
export function periodFromHeaders(texts: readonly string[]): CanonicalPeriod | null {
  const joined = texts.join(" ")
  const year = YEAR_RE.exec(joined)?.[1]
  if (year === undefined) return null
  const q = QUARTER_RE.exec(joined)
  const quarter = q?.[1] ?? q?.[2]
  return quarter === undefined
    ? { end: year, granularity: "year", label: year }
    : { end: `${year}-Q${quarter}`, granularity: "quarter", label: `${year} Q${quarter}` }
}
