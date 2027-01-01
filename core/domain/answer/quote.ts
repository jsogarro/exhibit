import { mapNormalizedRangeToOriginal } from "../search/page-text-norm"
import { claimBase, decimalsOf, fail, type EvidencePack, type EvidencePageSpan, type FailReason, type Verdict } from "./binding"
import type { QuoteClaim, Unit } from "./draft.schema"

export interface ResolvedQuoteSpan {
  readonly spanId: string
  readonly documentId: string
  readonly documentVersionId: string
  readonly documentTitle: string
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly textSha256: string
  readonly normStart: number
  readonly normEnd: number
  readonly origStart: number | null
  readonly origEnd: number | null
  readonly spanText: string
  readonly localNormStart: number
  readonly localNormEnd: number
  readonly quote: string
}

const PERIOD_RE = /\b(?:Q[1-4]\s*(?:19|20)\d{2}|(?:19|20)\d{2}\s*Q[1-4]|FY\s*(?:19|20)\d{2}|(?:19|20)\d{2})\b/gi
const CURRENCY_PATTERNS: Readonly<Record<string, RegExp>> = {
  USD: /(?:\$|US\$|\bUSD\b|\bdollars?\b)/i,
  EUR: /(?:€|\bEUR\b|\beuros?\b)/i,
  GBP: /(?:£|\bGBP\b|\bpounds?\b)/i,
  JPY: /(?:¥|\bJPY\b|\byen\b)/i,
}
const SCALE_PATTERNS: Readonly<Record<Exclude<Unit["scale"], "one">, RegExp>> = {
  thousand: /(?:\bthousands?\b|\b\d+(?:\.\d+)?\s*[kK]\b)/,
  million: /(?:\bmillions?\b|\bmn\b|\b\d+(?:\.\d+)?\s*[mM]\b)/,
  billion: /(?:\bbillions?\b|\bbn\b|\b\d+(?:\.\d+)?\s*[bB]\b)/,
  trillion: /(?:\btrillions?\b|\btn\b|\b\d+(?:\.\d+)?\s*[tT]\b)/,
}
const SCALE_MULTIPLIER: Readonly<Record<string, number>> = {
  k: 1e3,
  thousand: 1e3,
  thousands: 1e3,
  m: 1e6,
  mn: 1e6,
  million: 1e6,
  millions: 1e6,
  b: 1e9,
  bn: 1e9,
  billion: 1e9,
  billions: 1e9,
  t: 1e12,
  tn: 1e12,
  trillion: 1e12,
  trillions: 1e12,
}

const normPeriod = (s: string) =>
  s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/^fy\s*/, "")

function extractPeriods(text: string): readonly string[] {
  const seen = new Set<string>()
  for (const m of text.matchAll(PERIOD_RE)) {
    const key = normPeriod(m[0])
    if (key.length > 0) seen.add(key)
  }
  return Array.from(seen)
}

function periodMatches(a: string, b: string): boolean {
  const na = normPeriod(a)
  const nb = normPeriod(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const yearA = /\b(19|20)\d{2}\b/.exec(na)?.[0]
  const yearB = /\b(19|20)\d{2}\b/.exec(nb)?.[0]
  if (!yearA || !yearB || yearA !== yearB) return false
  const qA = /\bq([1-4])\b/.exec(na)?.[1]
  const qB = /\bq([1-4])\b/.exec(nb)?.[1]
  return !qA || !qB || qA === qB
}

function matchesQuotePeriod(quote: string, editionPeriod: string | null, claimedPeriod: string): boolean {
  const quotePeriods = extractPeriods(quote)
  if (quotePeriods.length > 0) {
    return quotePeriods.some((p) => periodMatches(p, claimedPeriod))
  }
  return editionPeriod !== null && periodMatches(editionPeriod, claimedPeriod)
}

function matchesCurrency(quote: string, currency: string | undefined): boolean {
  const code = currency ?? ""
  const re = CURRENCY_PATTERNS[code] ?? (code ? new RegExp(`\\b${code}\\b`, "i") : /[$€£¥]/)
  return re.test(quote)
}

function matchesQuoteUnit(quote: string, unit: Unit): boolean {
  if (unit.kind === "percent" && !/(?:%|\bpercent(?:age)?\b)/i.test(quote)) return false
  if (unit.kind === "bp" && !/\b(?:bps?|basis\s+points?)\b/i.test(quote)) return false
  if (unit.kind === "currency" && !matchesCurrency(quote, unit.currency)) return false
  return unit.scale === "one" || SCALE_PATTERNS[unit.scale].test(quote)
}

interface BoundQuoteNumber {
  readonly value: number
  readonly scaled: number
  readonly unitKind: Unit["kind"]
  readonly currency: string | null
  readonly scale: number
}

const CURRENCY_SYMBOL_TO_CODE: Readonly<Record<string, string>> = {
  $: "USD",
  us$: "USD",
  usd: "USD",
  dollar: "USD",
  dollars: "USD",
  "€": "EUR",
  eur: "EUR",
  euro: "EUR",
  euros: "EUR",
  "£": "GBP",
  gbp: "GBP",
  pound: "GBP",
  pounds: "GBP",
  "¥": "JPY",
  jpy: "JPY",
  yen: "JPY",
}

const BOUND_NUMBER_RE =
  /(?<![A-Za-z0-9.])(US\$|[$€£¥]|\b(?:USD|EUR|GBP|JPY)\s+)?([+-]?\d{1,3}(?:,\d{3})*(?:\.\d+)?|[+-]?\d+(?:\.\d+)?)(?:\s*(thousand|thousands|million|millions|billion|billions|trillion|trillions|mn|bn|tn|[kKmMbBtT])\b)?(?:\s*(%|percent(?:age)?\b|bps?\b|basis\s+points?\b|USD\b|EUR\b|GBP\b|JPY\b|dollars?\b|euros?\b|pounds?\b|yen\b))?/gi

function resolveLocalUnit(
  prefixRaw: string | undefined,
  suffixRaw: string | undefined,
): { readonly unitKind: Unit["kind"]; readonly currency: string | null } {
  const prefix = prefixRaw?.trim().toLowerCase() ?? ""
  const suffix = suffixRaw?.trim().toLowerCase() ?? ""
  if (prefix && CURRENCY_SYMBOL_TO_CODE[prefix]) {
    return { unitKind: "currency", currency: CURRENCY_SYMBOL_TO_CODE[prefix] }
  }
  if (suffix === "%" || suffix.startsWith("percent")) {
    return { unitKind: "percent", currency: null }
  }
  if (suffix === "bp" || suffix === "bps" || suffix.startsWith("basis")) {
    return { unitKind: "bp", currency: null }
  }
  if (suffix && CURRENCY_SYMBOL_TO_CODE[suffix]) {
    return { unitKind: "currency", currency: CURRENCY_SYMBOL_TO_CODE[suffix] }
  }
  return { unitKind: "number", currency: null }
}

function extractNumbersFromQuote(quote: string): readonly BoundQuoteNumber[] {
  const out: BoundQuoteNumber[] = []
  for (const m of quote.matchAll(BOUND_NUMBER_RE)) {
    const raw = Number(m[2].replaceAll(",", ""))
    if (!Number.isFinite(raw)) continue
    const scaleKey = m[3]?.toLowerCase()
    const scale = scaleKey ? (SCALE_MULTIPLIER[scaleKey] ?? 1) : 1
    const { unitKind, currency } = resolveLocalUnit(m[1], m[4])
    out.push({ value: raw, scaled: raw * scale, unitKind, currency, scale })
  }
  return out
}

function matchesLocalUnit(num: BoundQuoteNumber, unit: Unit | undefined): boolean {
  if (!unit) return true
  if (num.unitKind !== unit.kind) return false
  if (unit.kind === "currency" && unit.currency && num.currency !== unit.currency) return false
  const expectedScale = claimBase(1, { kind: "number", scale: unit.scale })
  return num.scale === expectedScale
}

function matchCandidateNumber(stated: number, actual: number, tol: number): "match" | "sign" | "miss" {
  if (Math.abs(Math.abs(stated) - Math.abs(actual)) > tol) return "miss"
  return Math.sign(stated) === Math.sign(actual) ? "match" : "sign"
}

function verifyClaimedQuoteValue(quote: string, claimedValue: number, unit?: Unit): Verdict {
  const nums = extractNumbersFromQuote(quote)
  const eligible = nums.filter((n) => matchesLocalUnit(n, unit))
  if (eligible.length === 0) return fail(nums.length > 0 && unit ? "binding_unit" : "value")
  const stated = unit ? claimBase(claimedValue, unit) : claimedValue
  const bpFactor = unit?.kind === "bp" ? 0.01 : 1
  const tol = 1e-9 * Math.max(1, Math.abs(stated)) + (unit ? claimBase(10 ** -(decimalsOf(claimedValue) + 2), unit) : 1e-9)
  const results = eligible.map((n) => matchCandidateNumber(stated, n.scaled * bpFactor, tol))
  if (results.includes("match")) return { ok: true, estimated: false }
  return fail(results.includes("sign") ? "sign" : "value")
}

function resolveSpanAccess(
  pack: EvidencePack,
  claim: QuoteClaim,
): { readonly span: EvidencePageSpan } | { readonly reason: FailReason } {
  const { spanRef } = claim
  const span = (pack.pageSpans ?? []).find(
    (s) =>
      s.spanId === spanRef.spanId &&
      s.documentVersionId === spanRef.documentVersionId &&
      s.pageNo === spanRef.pageNo,
  )
  if (!span) return { reason: "ref_unknown" }
  if (!span.entitled) return { reason: "not_entitled" }
  if (span.sourceDeleted) return { reason: "source_deleted" }
  if (span.suspect) return { reason: "suspect_source" }
  if (span.textSha256 !== spanRef.textSha256) return { reason: "span_digest_mismatch" }
  if (spanRef.normStart < span.normStart || spanRef.normEnd > span.normEnd || spanRef.normEnd <= spanRef.normStart) {
    return { reason: "span_offsets" }
  }
  return { span }
}

function verifyQuoteConstraints(claim: QuoteClaim, expected: string, editionPeriod: string | null): Verdict | null {
  if (claim.period !== undefined && !matchesQuotePeriod(expected, editionPeriod, claim.period)) {
    return fail("binding_period")
  }
  if (claim.unit !== undefined && !matchesQuoteUnit(expected, claim.unit)) {
    return fail("binding_unit")
  }
  if (claim.claimedValue !== undefined) {
    const valVerdict = verifyClaimedQuoteValue(expected, claim.claimedValue, claim.unit)
    if (!valVerdict.ok) return valVerdict
  }
  return null
}

export function verifyQuote(
  claim: QuoteClaim,
  pack: EvidencePack,
): { readonly verdict: Verdict; readonly resolvedSpan?: ResolvedQuoteSpan } {
  const access = resolveSpanAccess(pack, claim)
  if ("reason" in access) return { verdict: fail(access.reason) }
  const { span } = access
  const localStart = claim.spanRef.normStart - span.normStart
  const localEnd = claim.spanRef.normEnd - span.normStart
  const expected = span.text.slice(localStart, localEnd)
  if (claim.quote !== expected) {
    return { verdict: fail(span.text.includes(claim.quote) ? "span_offsets" : "quote_mismatch") }
  }
  const constraintErr = verifyQuoteConstraints(claim, expected, span.editionPeriod)
  if (constraintErr) return { verdict: constraintErr }

  const orig = mapNormalizedRangeToOriginal(span.offsetMap, {
    normStart: claim.spanRef.normStart,
    normEnd: claim.spanRef.normEnd,
  })
  return {
    verdict: { ok: true, estimated: false },
    resolvedSpan: {
      spanId: span.spanId,
      documentId: span.documentId,
      documentVersionId: span.documentVersionId,
      documentTitle: span.documentTitle,
      editionPeriod: span.editionPeriod,
      pageNo: span.pageNo,
      textSha256: span.textSha256,
      normStart: claim.spanRef.normStart,
      normEnd: claim.spanRef.normEnd,
      origStart: orig?.origStart ?? null,
      origEnd: orig?.origEnd ?? null,
      spanText: span.text,
      localNormStart: localStart,
      localNormEnd: localEnd,
      quote: expected,
    },
  }
}
