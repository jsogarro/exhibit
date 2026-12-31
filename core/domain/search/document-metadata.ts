export interface DocumentMetadataInput {
  readonly documentTitle?: string | null
  readonly publisherName?: string | null
  readonly seriesName?: string | null
  readonly editionLabel?: string | null
  readonly editionPeriod?: string | null
  readonly locator?: string | null
}

const MONTH_NAMES: readonly string[] = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
]

const YEAR_MONTH_RE = /\b(?:19|20)\d{2}\s+(0[1-9]|1[0-2])\b/g
const MONTH_YEAR_RE = /\b(0[1-9]|1[0-2])\s+(?:19|20)\d{2}\b/g
const PERIOD_DATE_RE = /^((?:19|20)\d{2})[-/](0[1-9]|1[0-2])(?:[-/]\d{2})?$/

function monthNameForNumber(twoDigitMonth: string): string | null {
  const index = Number(twoDigitMonth) - 1
  return index >= 0 && index < MONTH_NAMES.length ? MONTH_NAMES[index] : null
}

function hasWordCaseInsensitive(text: string, word: string): boolean {
  const lowerWords = new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))
  return lowerWords.has(word.toLowerCase())
}

function appendExpandedMonths(cleaned: string): string {
  const extras: string[] = []
  const addMonth = (mm: string): void => {
    const name = monthNameForNumber(mm)
    if (name && !hasWordCaseInsensitive(cleaned, name) && !extras.includes(name)) {
      extras.push(name)
    }
  }
  for (const m of cleaned.matchAll(YEAR_MONTH_RE)) addMonth(m[1])
  for (const m of cleaned.matchAll(MONTH_YEAR_RE)) addMonth(m[1])
  return extras.length > 0 ? `${cleaned} ${extras.join(" ")}` : cleaned
}

export function cleanLocatorFilename(locator: string): string {
  const trimmed = locator.trim()
  if (trimmed.length === 0) return ""
  const parts = trimmed.split(/[/\\]/).filter((p) => p.length > 0)
  const base = parts[parts.length - 1] ?? ""
  const withoutExt = base.replace(/\.pdf$/i, "")
  const cleaned = withoutExt
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .toLowerCase()
  if (cleaned.length === 0) return ""
  return appendExpandedMonths(cleaned)
}

function expandPeriodTokens(period: string, existing: string): readonly string[] {
  const match = PERIOD_DATE_RE.exec(period.trim())
  if (!match) return []
  const [, year, mm] = match
  const monthName = monthNameForNumber(mm)
  const candidates = monthName ? [year, mm, monthName] : [year, mm]
  return candidates.filter((token) => !hasWordCaseInsensitive(existing, token))
}

function buildNormalizedAliases(
  aliases?: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (!aliases) return map
  for (const [key, value] of Object.entries(aliases)) {
    const k = key.trim().toLowerCase()
    const v = value.trim()
    if (k.length > 0 && v.length > 0) map.set(k, v)
  }
  return map
}

function appendAliasExpansions(
  text: string,
  aliases?: Readonly<Record<string, string>>,
): string {
  const aliasMap = buildNormalizedAliases(aliases)
  if (aliasMap.size === 0 || text.length === 0) return text
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const lowerText = text.toLowerCase()
  const additions: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    const expansion = aliasMap.get(token)
    if (!expansion) continue
    const lowerExp = expansion.toLowerCase()
    if (seen.has(lowerExp) || lowerText.includes(lowerExp)) continue
    seen.add(lowerExp)
    additions.push(expansion)
  }
  return additions.length > 0 ? `${text} ${additions.join(" ")}` : text
}

function pushUniquePart(target: string[], seen: Set<string>, value: string | null | undefined): void {
  const trimmed = value?.trim()
  if (!trimmed) return
  const key = trimmed.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  target.push(trimmed)
}

export function buildDocumentMetadataText(
  input: DocumentMetadataInput,
  aliases?: Readonly<Record<string, string>>,
): string {
  const hasCatalogSeriesMetadata = [
    input.publisherName,
    input.seriesName,
    input.editionLabel,
    input.editionPeriod,
  ].some((v) => (v?.trim().length ?? 0) > 0)

  const parts: string[] = []
  const seen = new Set<string>()

  if (hasCatalogSeriesMetadata) {
    pushUniquePart(parts, seen, input.publisherName)
    pushUniquePart(parts, seen, input.seriesName)
    pushUniquePart(parts, seen, input.editionLabel)
    pushUniquePart(parts, seen, input.editionPeriod)
    pushUniquePart(parts, seen, input.documentTitle)
    if (input.editionPeriod) {
      const joined = parts.join(" ")
      for (const token of expandPeriodTokens(input.editionPeriod, joined)) {
        parts.push(token)
      }
    }
  } else {
    pushUniquePart(parts, seen, input.documentTitle)
    if (input.locator) {
      pushUniquePart(parts, seen, cleanLocatorFilename(input.locator))
    }
  }

  return appendAliasExpansions(parts.join(" ").trim(), aliases)
}
