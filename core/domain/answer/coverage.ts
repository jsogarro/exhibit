import { fail, type PackCoverage, type Verdict } from "./binding"
import type { CoverageClaim } from "./draft.schema"

export interface RequestedEntityPeriod {
  readonly entity: string
  readonly period: string
}

export interface VerifiedQuoteSupport {
  readonly quote: string
  readonly documentTitle: string
  readonly editionPeriod: string | null
  readonly claimedPeriod?: string
}

interface ParsedPeriod {
  readonly year: number
  readonly quarter?: number
  readonly month?: number
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted())

const MONTH_MAP: Readonly<Record<string, number>> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
}

const PERIOD_TOKEN_RE =
  /\b(?:FY\s*(?:19|20)\d{2}|Q[1-4][\s-]*(?:19|20)\d{2}|(?:19|20)\d{2}[\s-]*Q[1-4]|(?:19|20)\d{2}-(?:0[1-9]|1[0-2])|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(?:19|20)\d{2}|(?:19|20)\d{2})\b/gi

const TRAILING_PERIOD_RE =
  /\s+(FY\s*(?:19|20)\d{2}|Q[1-4][\s-]*(?:19|20)\d{2}|(?:19|20)\d{2}[\s-]*Q[1-4]|(?:19|20)\d{2}-(?:0[1-9]|1[0-2])|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(?:19|20)\d{2}|(?:19|20)\d{2})$/i

const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+|\n+/

function normPhrase(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

function containsNormalizedPhrase(haystack: string, needle: string): boolean {
  const h = normPhrase(haystack)
  const n = normPhrase(needle)
  if (h.length === 0 || n.length === 0) return false
  return ` ${h} `.includes(` ${n} `)
}

function parsePeriod(raw: string): ParsedPeriod | null {
  const cleaned = raw.normalize("NFKC").trim()
  const ym = /^(19\d{2}|20\d{2})-(0[1-9]|1[0-2])$/.exec(cleaned)
  if (ym) return { year: Number(ym[1]), month: Number(ym[2]) }
  const qFirst = /^q([1-4])[\s-]*(19\d{2}|20\d{2})$/i.exec(cleaned)
  if (qFirst) return { year: Number(qFirst[2]), quarter: Number(qFirst[1]) }
  const qLast = /^(19\d{2}|20\d{2})[\s-]*q([1-4])$/i.exec(cleaned)
  if (qLast) return { year: Number(qLast[1]), quarter: Number(qLast[2]) }
  const named = /^([a-z]+)\s+(19\d{2}|20\d{2})$/i.exec(cleaned)
  if (named) {
    const month = MONTH_MAP[named[1].toLowerCase()]
    if (month !== undefined) return { year: Number(named[2]), month }
  }
  const yr = /^(?:fy\s*)?(19\d{2}|20\d{2})$/i.exec(cleaned)
  return yr ? { year: Number(yr[1]) } : null
}

function periodSatisfiesRequested(candidateRaw: string, requestedRaw: string): boolean {
  const cand = parsePeriod(candidateRaw)
  const req = parsePeriod(requestedRaw)
  if (!cand || !req) return normPhrase(candidateRaw) === normPhrase(requestedRaw) && normPhrase(requestedRaw).length > 0
  if (cand.year !== req.year) return false
  if (req.quarter !== undefined) return cand.quarter === req.quarter
  if (req.month !== undefined) return cand.month === req.month
  return true
}

function extractPeriodsFromSegment(text: string): readonly string[] {
  const out: string[] = []
  for (const m of text.matchAll(PERIOD_TOKEN_RE)) out.push(m[0].trim())
  return out
}

function parseEntityPeriodFromLabel(label: string): RequestedEntityPeriod | null {
  const trimmed = label.trim()
  const match = TRAILING_PERIOD_RE.exec(trimmed)
  if (!match) return null
  const period = match[1].trim()
  const entity = trimmed.slice(0, match.index).trim()
  if (entity.length === 0 || period.length === 0) return null
  return { entity, period }
}

function segmentSupportsPair(params: {
  readonly segment: string
  readonly pair: RequestedEntityPeriod
  readonly quoteHasAnyExplicitPeriod: boolean
  readonly editionPeriod: string | null
}): boolean {
  if (!containsNormalizedPhrase(params.segment, params.pair.entity)) return false
  const segPeriods = extractPeriodsFromSegment(params.segment)
  if (segPeriods.length > 0) {
    return segPeriods.some((p) => periodSatisfiesRequested(p, params.pair.period))
  }
  if (params.quoteHasAnyExplicitPeriod) return false
  return params.editionPeriod !== null && periodSatisfiesRequested(params.editionPeriod, params.pair.period)
}

export function quoteSupportsEntityPeriod(
  quote: VerifiedQuoteSupport,
  pair: RequestedEntityPeriod,
): boolean {
  if (quote.claimedPeriod !== undefined && !periodSatisfiesRequested(quote.claimedPeriod, pair.period)) {
    return false
  }
  const quoteHasAnyExplicitPeriod = extractPeriodsFromSegment(quote.quote).length > 0
  const segments = quote.quote.split(SENTENCE_SPLIT_RE).map((s) => s.trim()).filter((s) => s.length > 0)
  return segments.some((segment) =>
    segmentSupportsPair({ segment, pair, quoteHasAnyExplicitPeriod, editionPeriod: quote.editionPeriod }),
  )
}

export function reconcileCoverageWithVerifiedQuotes(params: {
  readonly coverage: PackCoverage
  readonly requestedPairs?: readonly RequestedEntityPeriod[]
  readonly verifiedQuotes: readonly VerifiedQuoteSupport[]
}): PackCoverage {
  const { coverage, requestedPairs, verifiedQuotes } = params
  if (coverage.missing.length === 0 || verifiedQuotes.length === 0) return coverage

  const pairByLabel = new Map<string, RequestedEntityPeriod>()
  for (const p of requestedPairs ?? []) {
    pairByLabel.set(`${p.entity} ${p.period}`, p)
  }

  const newlyFound: string[] = []
  const stillMissing: string[] = []
  for (const label of coverage.missing) {
    const pair = pairByLabel.get(label) ?? parseEntityPeriodFromLabel(label)
    if (pair && verifiedQuotes.some((q) => quoteSupportsEntityPeriod(q, pair))) {
      newlyFound.push(label)
    } else {
      stillMissing.push(label)
    }
  }
  if (newlyFound.length === 0) return coverage
  return {
    ...coverage,
    found: Array.from(new Set([...coverage.found, ...newlyFound])),
    missing: stillMissing,
  }
}

export function revertDroppedQuoteCoverage(params: {
  readonly coverage: PackCoverage
  readonly droppedQuotes: readonly VerifiedQuoteSupport[]
  readonly survivingQuotes: readonly VerifiedQuoteSupport[]
  readonly survivingNumericTexts: readonly string[]
}): PackCoverage {
  const { coverage, droppedQuotes, survivingQuotes, survivingNumericTexts } = params
  if (droppedQuotes.length === 0 || coverage.found.length === 0) return coverage

  const keptFound: string[] = []
  const reverted: string[] = []
  for (const label of coverage.found) {
    const pair = parseEntityPeriodFromLabel(label)
    const lostQuoteSupport =
      pair !== null &&
      droppedQuotes.some((q) => quoteSupportsEntityPeriod(q, pair)) &&
      !survivingQuotes.some((q) => quoteSupportsEntityPeriod(q, pair)) &&
      !survivingNumericTexts.some(
        (t) => containsNormalizedPhrase(t, pair.entity) && containsNormalizedPhrase(t, pair.period),
      )
    if (lostQuoteSupport) reverted.push(label)
    else keptFound.push(label)
  }
  if (reverted.length === 0) return coverage
  return {
    ...coverage,
    found: keptFound,
    missing: Array.from(new Set([...coverage.missing, ...reverted])),
  }
}

export function isRenderedCoverageText(text: string | null): boolean {
  return text !== null && (text.startsWith("Found:") || text.startsWith("Not found in the available sources:"))
}

/** Coverage is recomputed by code from retrieval and entitlements; the model's copy must equal it (B§4.3). */
export function verifyCoverage(claim: CoverageClaim, coverage: PackCoverage): Verdict {
  const equal = sameSet(claim.requested, coverage.requested)
    && sameSet(claim.found, coverage.found)
    && sameSet(claim.missing, coverage.missing)
    && claim.inaccessible === coverage.inaccessible
  return equal ? { ok: true, estimated: false } : fail("coverage_mismatch")
}
