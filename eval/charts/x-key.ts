// Typed x keys for scoring: publisher strings and model spellings of one period collapse to one key.
export type PeriodFreq = "day" | "month" | "quarter" | "half" | "year"

export type XKey =
  | { readonly kind: "period"; readonly freq: PeriodFreq; readonly idx: number }
  | { readonly kind: "label"; readonly text: string }

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const MONTH_RE = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?"
const YEAR_RE = "(1[89]\\d\\d|2[01]\\d\\d)"
const MS_PER_DAY = 86_400_000

const month = (y: number, m: number): XKey => ({ kind: "period", freq: "month", idx: y * 12 + m - 1 })
const monthName = (name: string): number => MONTHS.indexOf(name.slice(0, 3)) + 1

function dayKey(y: number, m: number, d: number): XKey | null {
  const t = Date.UTC(y, m - 1, d)
  const date = new Date(t)
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? { kind: "period", freq: "day", idx: Math.round(t / MS_PER_DAY) } : null
}

type Rule = readonly [pattern: RegExp, build: (m: RegExpExecArray) => XKey | null]

const quarter = (y: string, q: string): XKey => ({ kind: "period", freq: "quarter", idx: Number(y) * 4 + Number(q) - 1 })
const half = (y: string, h: string): XKey => ({ kind: "period", freq: "half", idx: Number(y) * 2 + Number(h) - 1 })

const RULES: readonly Rule[] = [
  [new RegExp(`^${YEAR_RE}$`), (m) => ({ kind: "period", freq: "year", idx: Number(m[1]) })],
  [new RegExp(`^${YEAR_RE}\\W*q([1-4])$`), (m) => quarter(m[1], m[2])],
  [new RegExp(`^q([1-4])\\W*${YEAR_RE}$`), (m) => quarter(m[2], m[1])],
  [new RegExp(`^${YEAR_RE}\\W*h([12])$`), (m) => half(m[1], m[2])],
  [new RegExp(`^h([12])\\W*${YEAR_RE}$`), (m) => half(m[2], m[1])],
  [new RegExp(`^${MONTH_RE}\\W*${YEAR_RE}$`), (m) => month(Number(m[2]), monthName(m[1]))],
  [new RegExp(`^${YEAR_RE}\\W*${MONTH_RE}$`), (m) => month(Number(m[1]), monthName(m[2]))],
  [new RegExp(`^${YEAR_RE}[-/](0?[1-9]|1[0-2])$`), (m) => month(Number(m[1]), Number(m[2]))],
  [new RegExp(`^(0?[1-9]|1[0-2])[-/]${YEAR_RE}$`), (m) => month(Number(m[2]), Number(m[1]))],
  [new RegExp(`^${YEAR_RE}[-/](\\d\\d?)[-/](\\d\\d?)$`), (m) => dayKey(Number(m[1]), Number(m[2]), Number(m[3]))],
  [new RegExp(`^(\\d\\d?)/(\\d\\d?)/${YEAR_RE}$`), (m) => dayKey(Number(m[3]), Number(m[1]), Number(m[2]))],
  [new RegExp(`^${MONTH_RE}\\s*(\\d\\d?),?\\s*${YEAR_RE}$`), (m) => dayKey(Number(m[3]), monthName(m[1]), Number(m[2]))],
]

function parsePeriod(text: string): XKey | null {
  for (const [pattern, build] of RULES) {
    const m = pattern.exec(text)
    if (m) {
      return build(m)
    }
  }
  return null
}

export function parseXKey(x: string | number): XKey {
  const text = String(x).normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ")
  return parsePeriod(text) ?? { kind: "label", text }
}

const RANK: Readonly<Record<PeriodFreq, number>> = { day: 0, month: 1, quarter: 2, half: 3, year: 4 }
// Months per period for the calendar units above month.
const MONTHS_PER: Readonly<Partial<Record<PeriodFreq, number>>> = { quarter: 3, half: 6, year: 12 }
const PERIODS_PER_YEAR: Readonly<Record<PeriodFreq, number>> = { day: 0, month: 12, quarter: 4, half: 2, year: 1 }

// The index of the period at `freq` that contains `key`, or null when the key is coarser than `freq`.
export const isCoarser = (a: PeriodFreq, b: PeriodFreq): boolean => RANK[a] > RANK[b]

export function indexAt(key: XKey & { readonly kind: "period" }, freq: PeriodFreq): number | null {
  if (RANK[key.freq] > RANK[freq]) return null
  if (key.freq === freq) return key.idx
  const monthIdx = key.freq === "day" ? monthOfDay(key.idx) : monthIndexOf(key)
  const per = MONTHS_PER[freq]
  return freq === "month" ? monthIdx : Math.floor(monthIdx / (per ?? 1))
}

function monthOfDay(days: number): number {
  const d = new Date(days * MS_PER_DAY)
  return d.getUTCFullYear() * 12 + d.getUTCMonth()
}

// First month (as a year*12+m-1 index) of a month, quarter, half or year period.
function monthIndexOf(key: XKey & { readonly kind: "period" }): number {
  return key.freq === "month" ? key.idx : key.idx * (12 / PERIODS_PER_YEAR[key.freq])
}
