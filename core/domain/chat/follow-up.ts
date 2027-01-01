import type { BoundedConversationContext } from "./context"

export { detectScopeAmbiguity, enforceConversationPeriodGuard } from "./follow-up-guards"

export interface EntityPeriodPair {
  readonly entity: string
  readonly period: string
}

const COMPOUND_PERIOD_RE = /\b(?:FY\s*(?:19|20)\d{2}|Q[1-4][\s-]*(?:19|20)\d{2}|(?:19|20)\d{2}[\s-]*Q[1-4]|(?:19|20)\d{2}-(?:0[1-9]|1[0-2])|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+(?:19|20)\d{2})\b/gi
const YEAR_RE = /\b(?:19|20)\d{2}\b/g
const FOLLOWUP_LEAD_RE = /^\s*(?:and\b|what\s+about\b|how\s+about\b|in\s+(?:19|20)\d{2}\b|for\s+(?:19|20)\d{2}\b|same\s+for\b)/i
const PRONOUN_RE = /\b(?:it|its|that|those|them|they|this|these|same|previous|earlier|above)\b/i
const STOPWORDS = new Set([
  "the", "and", "for", "with", "what", "when", "where", "which", "about", "how", "from", "into",
  "this", "that", "those", "these", "them", "they", "their", "there", "was", "were", "are", "did",
  "does", "show", "give", "tell", "report", "explain", "explanation", "change", "same", "previous",
])

export function normLabel(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

function normPeriodStr(s: string): string {
  return normLabel(s).replace(/^fy\s*/, "")
}

export function extractPeriodsFromText(text: string): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const masked = text.replace(COMPOUND_PERIOD_RE, (match) => {
    const key = normLabel(match)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(match.trim())
    }
    return " ".repeat(match.length)
  })
  for (const m of masked.matchAll(YEAR_RE)) {
    const key = normLabel(m[0])
    if (!seen.has(key)) {
      seen.add(key)
      out.push(m[0])
    }
  }
  return out
}

export function periodMatchesExplicit(candidatePeriod: string, explicitPeriods: readonly string[]): boolean {
  if (explicitPeriods.length === 0) return true
  const candNorm = normPeriodStr(candidatePeriod)
  if (candNorm.length === 0) return false
  for (const exp of explicitPeriods) {
    const expNorm = normPeriodStr(exp)
    if (candNorm === expNorm) return true
    if (/^(?:19|20)\d{2}$/.test(expNorm) && new RegExp(`\\b${expNorm}\\b`).test(candNorm)) {
      return true
    }
  }
  return false
}

export function isFollowUpQuestion(question: string): boolean {
  const trimmed = question.trim()
  if (FOLLOWUP_LEAD_RE.test(trimmed) || PRONOUN_RE.test(trimmed)) return true
  const stripped = trimmed.replace(COMPOUND_PERIOD_RE, " ").replace(YEAR_RE, " ")
  const contentWords = stripped
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
  return contentWords.length === 0 && extractPeriodsFromText(trimmed).length > 0
}

export function extractTopicTerms(text: string, excludePeriods: readonly string[]): readonly string[] {
  const excluded = new Set(excludePeriods.map(normPeriodStr))
  const withoutPeriods = text.replace(COMPOUND_PERIOD_RE, " ").replace(YEAR_RE, " ")
  const terms: string[] = []
  const seen = new Set<string>()
  for (const raw of withoutPeriods.split(/[^a-zA-Z0-9%$-]+/)) {
    const lower = raw.toLowerCase()
    if (lower.length < 2 || STOPWORDS.has(lower) || excluded.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    terms.push(raw)
  }
  return terms
}

function matchesPendingClarificationReply(
  question: string,
  candidates: readonly string[],
): boolean {
  const qNorm = normLabel(question)
  if (qNorm.length === 0) return false
  if (candidates.filter((cand) => normLabel(cand) === qNorm).length === 1) return true
  const matched = candidates.filter((cand) => {
    const cNorm = normLabel(cand)
    return cNorm.length > 0 && qNorm.includes(cNorm)
  })
  return matched.length === 1
}

function resolveEffectiveFollowUpPeriods(params: {
  readonly explicitPeriods: readonly string[]
  readonly isClarificationReply: boolean
  readonly pendingReason?: string
  readonly priorPeriods: readonly string[]
}): readonly string[] {
  if (params.explicitPeriods.length > 0) return params.explicitPeriods
  if (params.isClarificationReply && params.pendingReason !== "ambiguous_period") return params.priorPeriods
  return []
}

export function resolveFollowUpRetrievalQuery(
  question: string,
  context: BoundedConversationContext,
): {
  readonly retrievalQuery: string
  readonly usedPriorContext: boolean
  readonly explicitPeriods: readonly string[]
  readonly inheritedTopics: readonly string[]
} {
  const explicitPeriods = extractPeriodsFromText(question)
  const latest = context.exchanges.at(-1)
  const pending = latest?.pendingClarification
  const isClarificationReply =
    pending !== undefined &&
    (matchesPendingClarificationReply(question, pending.candidates) || isFollowUpQuestion(question))
  if (!latest || (!isClarificationReply && !isFollowUpQuestion(question))) {
    return { retrievalQuery: question, usedPriorContext: false, explicitPeriods, inheritedTopics: [] }
  }
  const effectivePeriods = resolveEffectiveFollowUpPeriods({
    explicitPeriods,
    isClarificationReply,
    pendingReason: pending?.reason,
    priorPeriods: latest.periods,
  })
  const priorTopics = [...latest.entities, ...extractTopicTerms(latest.question, latest.periods)]
  const currentTerms = extractTopicTerms(question, explicitPeriods)
  const merged: string[] = []
  const seen = new Set<string>()
  for (const token of [...currentTerms, ...priorTopics, ...effectivePeriods]) {
    const key = token.toLowerCase()
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    merged.push(token)
  }
  const retrievalQuery = merged.join(" ").slice(0, 300).trim()
  return {
    retrievalQuery: retrievalQuery.length > 0 ? retrievalQuery : question,
    usedPriorContext: true,
    explicitPeriods: effectivePeriods,
    inheritedTopics: priorTopics.slice(0, 8),
  }
}

function buildContextCorpusLower(context: BoundedConversationContext): string {
  return context.exchanges
    .map((e) => `${e.question} ${e.answerText} ${e.entities.join(" ")} ${e.periods.join(" ")}`)
    .join(" ")
    .toLowerCase()
}

export function validatePlannedRequests(params: {
  readonly question: string
  readonly context: BoundedConversationContext
  readonly planned: readonly EntityPeriodPair[]
  readonly scopeTexts: readonly string[]
}): {
  readonly validated: readonly EntityPeriodPair[]
  readonly rejectedPeriodDrift: boolean
  readonly rejectedOutOfScope: boolean
} {
  const qLower = params.question.toLowerCase()
  const explicitPeriods = extractPeriodsFromText(params.question)
  const priorLower = buildContextCorpusLower(params.context)
  const scopeLower = params.scopeTexts.join(" ").toLowerCase()
  const validated: EntityPeriodPair[] = []
  let rejectedPeriodDrift = false
  let rejectedOutOfScope = false

  for (const req of params.planned) {
    const entLower = req.entity.toLowerCase()
    const perLower = req.period.toLowerCase()
    const periodValid =
      explicitPeriods.length > 0
        ? periodMatchesExplicit(req.period, explicitPeriods)
        : qLower.includes(perLower) || (priorLower.includes(perLower) && scopeLower.includes(perLower))
    if (!periodValid) {
      rejectedPeriodDrift = true
      continue
    }
    const entityInQuestion = qLower.includes(entLower)
    const entityFromContextInScope = priorLower.includes(entLower) && scopeLower.includes(entLower)
    if (!entityInQuestion && !entityFromContextInScope) {
      rejectedOutOfScope = true
      continue
    }
    validated.push(req)
  }
  return { validated, rejectedPeriodDrift, rejectedOutOfScope }
}

export function validatePlannedNextQuery(params: {
  readonly question: string
  readonly nextQuery: string | null
}): { readonly nextQuery: string | null; readonly rejectedPeriodDrift: boolean } {
  if (!params.nextQuery) return { nextQuery: null, rejectedPeriodDrift: false }
  const explicitPeriods = extractPeriodsFromText(params.question)
  if (explicitPeriods.length === 0) return { nextQuery: params.nextQuery, rejectedPeriodDrift: false }
  const nextPeriods = extractPeriodsFromText(params.nextQuery)
  const drifted = nextPeriods.some((p) => !periodMatchesExplicit(p, explicitPeriods))
  return drifted ? { nextQuery: null, rejectedPeriodDrift: true } : { nextQuery: params.nextQuery, rejectedPeriodDrift: false }
}
