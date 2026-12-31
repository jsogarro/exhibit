export interface ParsedOperators {
  readonly q: string
  readonly kind?: "chart" | "table"
  readonly from?: string
  readonly to?: string
}

const KIND_WORDS: Readonly<Partial<Record<string, "chart" | "table">>> = {
  chart: "chart",
  charts: "chart",
  table: "table",
  tables: "table",
}

const YEAR = /^(\d{4})$/
const YEAR_RANGE = /^(\d{4})-(\d{4})$/

function validYear(year: number): boolean {
  return year >= 1990 && year <= 2099
}

interface YearRange {
  readonly from: string
  readonly to: string
}

function yearRange(token: string): YearRange | null {
  const single = YEAR.exec(token)
  if (single) {
    const year = Number(single[1])
    return validYear(year) ? { from: `${String(year)}-01`, to: `${String(year)}-12` } : null
  }
  const range = YEAR_RANGE.exec(token)
  if (!range) return null
  const first = Number(range[1])
  const last = Number(range[2])
  if (!validYear(first) || !validYear(last) || first > last) return null
  return { from: `${String(first)}-01`, to: `${String(last)}-12` }
}

export function parseOperators(text: string): ParsedOperators {
  const rest: string[] = []
  let kind: "chart" | "table" | undefined
  let range: YearRange | null = null
  for (const token of text.split(/\s+/).filter((t) => t.length > 0)) {
    const kindWord = KIND_WORDS[token.toLowerCase()]
    const years: YearRange | null = range ? null : yearRange(token)
    if (kindWord && !kind) kind = kindWord
    else if (years) range = years
    else rest.push(token)
  }
  return {
    q: rest.join(" "),
    ...(kind ? { kind } : {}),
    ...range,
  }
}
