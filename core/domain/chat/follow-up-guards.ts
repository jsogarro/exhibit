import {
  refKey,
  type ClarificationNeed,
  type ClarificationReason,
  type EvidenceItem,
  type EvidencePageSpan,
  type EvidenceValue,
} from "../answer/binding"
import type { PlannerClarification } from "../answer/plan.schema"
import type { VerifiedDraft } from "../answer/verifier"
import type { BoundedConversationContext } from "./context"
import { extractPeriodsFromText, extractTopicTerms, normLabel, periodMatchesExplicit } from "./follow-up"

const SAFE_FALLBACK_CLARIFICATION =
  "The request is ambiguous for the selected sources. Please specify the exact series, source, or period."

const CLARIFICATION_PROMPTS: Readonly<Record<ClarificationReason, (list: string) => string>> = {
  ambiguous_series: (list) => `Multiple matching series exist in the selected sources (${list}). Which one did you mean?`,
  ambiguous_entity: (list) => `Multiple matching entities exist in the selected sources (${list}). Which one did you mean?`,
  ambiguous_period: (list) => `Multiple matching periods exist in the selected sources (${list}). Which one did you mean?`,
  ambiguous_source: (list) => `Multiple selected sources could match (${list}). Which one did you mean?`,
}

export function formatControlledClarificationPrompt(
  reason: ClarificationReason,
  candidates: readonly string[],
): string {
  if (candidates.length < 2) return SAFE_FALLBACK_CLARIFICATION
  return CLARIFICATION_PROMPTS[reason](candidates.join(", "))
}

function quoteMatchesExplicitPeriods(
  entry: VerifiedDraft["sentences"][number],
  explicitPeriods: readonly string[],
): boolean {
  if (entry.sentence.kind !== "quote") return true
  if (entry.sentence.period) return periodMatchesExplicit(entry.sentence.period, explicitPeriods)
  const quotePeriods = extractPeriodsFromText(entry.sentence.quote)
  if (quotePeriods.length > 0) return quotePeriods.some((p) => periodMatchesExplicit(p, explicitPeriods))
  const editionPeriod = entry.resolvedSpan?.editionPeriod
  return !editionPeriod || periodMatchesExplicit(editionPeriod, explicitPeriods)
}

export function enforceConversationPeriodGuard(
  verified: VerifiedDraft,
  explicitPeriods: readonly string[],
): { readonly verified: VerifiedDraft; readonly rejectedCount: number } {
  if (explicitPeriods.length === 0) return { verified, rejectedCount: 0 }
  const rejectedRefs = new Set<string>()
  let rejectedCount = 0

  const firstPass = verified.sentences.map((entry) => {
    if (!entry.verdict.ok) return entry
    if (entry.sentence.kind === "numeric") {
      if (periodMatchesExplicit(entry.sentence.period, explicitPeriods)) return entry
      rejectedRefs.add(refKey(entry.sentence.ref))
      rejectedCount += 1
      return { ...entry, verdict: { ok: false as const, reason: "binding_period" as const } }
    }
    if (entry.sentence.kind === "quote" && !quoteMatchesExplicitPeriods(entry, explicitPeriods)) {
      rejectedCount += 1
      return { ...entry, verdict: { ok: false as const, reason: "binding_period" as const } }
    }
    return entry
  })
  if (rejectedRefs.size === 0) return { verified: { sentences: firstPass }, rejectedCount }

  const secondPass = firstPass.map((entry) => {
    if (!entry.verdict.ok) return entry
    if (entry.sentence.kind === "derived" && entry.sentence.inputs.some((r) => rejectedRefs.has(refKey(r)))) {
      rejectedCount += 1
      return { ...entry, verdict: { ok: false as const, reason: "input_unverified" as const } }
    }
    if (
      entry.sentence.kind === "qualitative" &&
      [entry.sentence.subject, ...entry.sentence.object].some((r) => rejectedRefs.has(refKey(r)))
    ) {
      rejectedCount += 1
      return { ...entry, verdict: { ok: false as const, reason: "input_unverified" as const } }
    }
    return entry
  })
  return { verified: { sentences: secondPass }, rejectedCount }
}

function addCanonicalLabel(map: Map<string, string>, raw: string | null | undefined): void {
  const trimmed = raw?.trim()
  if (!trimmed) return
  const key = normLabel(trimmed)
  if (key.length > 0 && !map.has(key)) map.set(key, trimmed)
}

function collectItemLabels(item: EvidenceItem, canonical: Map<string, string>): void {
  addCanonicalLabel(canonical, item.title)
  for (const ent of item.documentEntities) addCanonicalLabel(canonical, ent)
  for (const v of item.values) {
    for (const h of v.headers) addCanonicalLabel(canonical, h)
    addCanonicalLabel(canonical, v.period)
  }
}

function collectCanonicalAccessibleLabels(
  items: readonly EvidenceItem[],
  pageSpans: readonly EvidencePageSpan[] = [],
): ReadonlyMap<string, string> {
  const canonical = new Map<string, string>()
  for (const item of items) {
    if (item.entitled && !item.sourceDeleted && !item.suspect) collectItemLabels(item, canonical)
  }
  for (const span of pageSpans) {
    if (!span.entitled || span.sourceDeleted || span.suspect) continue
    addCanonicalLabel(canonical, span.documentTitle)
    addCanonicalLabel(canonical, span.editionPeriod)
  }
  return canonical
}

function validatePlannerCandidates(
  rawCandidates: readonly string[],
  canonicalLabels: ReadonlyMap<string, string>,
): readonly string[] {
  const matched = new Map<string, string>()
  for (const raw of rawCandidates) {
    const key = normLabel(raw)
    const canonical = canonicalLabels.get(key)
    if (canonical) matched.set(key, canonical)
  }
  return Array.from(matched.values()).toSorted((a, b) => a.localeCompare(b))
}

function matchValueSeriesHeader(
  v: EvidenceValue,
  queryTerms: readonly string[],
  explicitPeriods: readonly string[],
): { readonly key: string; readonly label: string } | null {
  if (v.value === null) return null
  if (explicitPeriods.length > 0 && (!v.period || !periodMatchesExplicit(v.period, explicitPeriods))) return null
  const primaryHeader = v.headers[0]?.trim()
  if (!primaryHeader) return null
  const headerNorm = normLabel(primaryHeader)
  if (!queryTerms.some((t) => headerNorm.includes(t) && headerNorm !== t)) return null
  return { key: headerNorm, label: primaryHeader }
}

function collectMatchingSeriesCandidates(
  items: readonly EvidenceItem[],
  queryTerms: readonly string[],
  explicitPeriods: readonly string[],
): readonly string[] {
  const candidates = new Map<string, string>()
  for (const item of items) {
    if (!item.entitled || item.sourceDeleted || item.suspect) continue
    for (const v of item.values) {
      const matched = matchValueSeriesHeader(v, queryTerms, explicitPeriods)
      if (matched) candidates.set(matched.key, matched.label)
    }
  }
  return Array.from(candidates.values()).toSorted((a, b) => a.localeCompare(b))
}

function detectDeterministicSeriesAmbiguity(params: {
  readonly question: string
  readonly context: BoundedConversationContext
  readonly items: readonly EvidenceItem[]
}): ClarificationNeed | null {
  const explicitPeriods = extractPeriodsFromText(params.question)
  const queryTerms = extractTopicTerms(params.question, explicitPeriods).map((t) => t.toLowerCase())
  if (queryTerms.length === 0) return null
  const matching = collectMatchingSeriesCandidates(params.items, queryTerms, explicitPeriods)
  if (matching.length < 2) return null

  const qNorm = normLabel(params.question)
  if (matching.filter((c) => normLabel(c) === qNorm).length === 1) return null
  if (matching.filter((c) => qNorm.includes(normLabel(c))).length === 1) return null

  const latest = params.context.exchanges.at(-1)
  const priorAnswer = latest?.pendingClarification ? "" : (latest?.answerText ?? "")
  const disambigText = normLabel(`${params.question} ${latest?.question ?? ""} ${priorAnswer}`)
  const specificallyNamed = matching.filter((c) => disambigText.includes(normLabel(c)))
  if (specificallyNamed.length === 1) return null

  return {
    reason: "ambiguous_series",
    prompt: formatControlledClarificationPrompt("ambiguous_series", matching),
    candidates: matching,
    source: "scope_ambiguity",
  }
}

export function detectScopeAmbiguity(params: {
  readonly question: string
  readonly context: BoundedConversationContext
  readonly items: readonly EvidenceItem[]
  readonly pageSpans?: readonly EvidencePageSpan[]
  readonly plannerClarification?: PlannerClarification | null
}): ClarificationNeed | null {
  if (params.plannerClarification) {
    const canonical = collectCanonicalAccessibleLabels(params.items, params.pageSpans)
    const validated = validatePlannerCandidates(params.plannerClarification.candidates, canonical)
    if (validated.length >= 2) {
      return {
        reason: params.plannerClarification.reason,
        prompt: formatControlledClarificationPrompt(params.plannerClarification.reason, validated),
        candidates: validated,
        source: "planner",
      }
    }
    const deterministicFallback = detectDeterministicSeriesAmbiguity(params)
    if (deterministicFallback) return deterministicFallback
    return {
      reason: params.plannerClarification.reason,
      prompt: SAFE_FALLBACK_CLARIFICATION,
      candidates: [],
      source: "planner",
    }
  }
  return detectDeterministicSeriesAmbiguity(params)
}
