import type { Id } from "../ids"
import { refKey, type ClarificationNeed, type FailReason, type PackCoverage } from "./binding"
import {
  reconcileCoverageWithVerifiedQuotes,
  type RequestedEntityPeriod,
  type VerifiedQuoteSupport,
} from "./coverage"
import { SCALES, type ChatDraftSentence, type NumericClaim, type Ref, type Unit } from "./draft.schema"
import type { ExhibitBox, ExhibitCard, ExhibitCoverage } from "./exhibits"
import { FRAMING, renderFraming } from "./framing"
import { OP_LABELS, RELATION_LABELS, USER_STRINGS, withheldLine } from "./strings"
import type { ResolvedQuoteSpan, VerifiedDraft } from "./verifier"

export type WithheldClass = "no_evidence" | "ambiguous_binding" | "mismatch" | "source_deleted" | "ineligible_estimate"
export type CapName = "model_calls" | "retrieval_rounds" | "retries" | "wall_clock" | "budget"

export type SpanHighlightFallbackReason =
  | "missing_word_boxes"
  | "ambiguous_match"
  | "no_word_match"
  | "unsupported_rotation"
  | "missing_dimensions"

export interface ReleasedSpanHighlight {
  readonly status: "mapped" | "quote_only"
  readonly boxes: readonly ExhibitBox[]
  readonly pageWidthPt: number | null
  readonly pageHeightPt: number | null
  readonly rotation: number
  readonly reason?: SpanHighlightFallbackReason
}

export interface ReleasedSpanRef {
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
  readonly quote: string
  readonly highlight?: ReleasedSpanHighlight
}

export interface ReleasedSentence {
  readonly id: string
  readonly text: string | null
  readonly refs: readonly Ref[]
  readonly spanRefs?: readonly ReleasedSpanRef[]
  readonly estimated: boolean
  readonly inTrash?: true
}

/** The only type text, report and speech accept (§7, AC-69). */
export interface ReleasedAnswer {
  readonly askId: Id<"ask">
  readonly sentences: readonly ReleasedSentence[]
  readonly withheld: { readonly count: number; readonly byReason: Record<WithheldClass, number> }
  readonly coverage: PackCoverage
  readonly state: "answered" | "partial" | "abstained"
  readonly capReached?: CapName
  readonly clarification?: ClarificationNeed
  readonly exhibits?: readonly ExhibitCard[]
  readonly exhibitCoverage?: ExhibitCoverage
}

const CLASS_OF: Readonly<Record<FailReason, WithheldClass>> = {
  ref_unknown: "no_evidence", not_entitled: "no_evidence", no_value: "no_evidence", input_unverified: "no_evidence",
  suspect_source: "no_evidence",
  source_deleted: "source_deleted", ambiguous_binding: "ambiguous_binding", ineligible_estimate: "ineligible_estimate",
  binding_entity: "mismatch", binding_metric: "mismatch", binding_period: "mismatch", binding_unit: "mismatch",
  sign: "mismatch", value: "mismatch", exact_on_estimate: "mismatch", derived_units: "mismatch",
  derived_value: "mismatch", relation: "mismatch", coverage_mismatch: "mismatch",
  quote_mismatch: "mismatch", span_offsets: "mismatch", span_digest_mismatch: "mismatch", paraphrase_disabled: "mismatch",
}

const CURRENCY_SIGNS: Readonly<Record<string, string>> = { USD: "$", EUR: "€", GBP: "£", JPY: "¥" }

export function formatValue(value: number, unit: Unit, estimated: boolean): string {
  const magnitude = String(Math.abs(value))
  const sign = value < 0 ? "-" : ""
  const scaleWord = SCALES[unit.scale] === 1 ? "" : ` ${unit.scale}`
  const body = {
    currency: () => `${sign}${CURRENCY_SIGNS[unit.currency ?? ""] ?? `${unit.currency ?? ""} `}${magnitude}${scaleWord}`,
    percent: () => `${sign}${magnitude}%`,
    bp: () => `${sign}${magnitude} bp`,
    number: () => `${sign}${magnitude}${scaleWord}`,
  }[unit.kind]()
  return estimated ? `${USER_STRINGS.estimated} ${body}` : body
}

const labelOf = (c: NumericClaim) => `${c.entity} ${c.metric}, ${c.period}`

function refsOf(s: ChatDraftSentence): readonly Ref[] {
  switch (s.kind) {
    case "numeric": return [s.ref]
    case "derived": return s.inputs
    case "qualitative": return [s.subject, ...s.object]
    case "coverage":
    case "framing":
    case "quote": return []
  }
}

interface RenderContext {
  readonly byRef: ReadonlyMap<string, NumericClaim>
  readonly coverage: PackCoverage
  readonly question: string
}

function renderSentence(
  params: { readonly sentence: ChatDraftSentence; readonly estimated: boolean; readonly resolvedSpan?: ResolvedQuoteSpan },
  ctx: RenderContext,
): string {
  const { sentence: s, estimated, resolvedSpan } = params
  const label = (r: Ref) => {
    const c = ctx.byRef.get(refKey(r))
    return c ? labelOf(c) : ""
  }
  switch (s.kind) {
    case "numeric": return `${labelOf(s)}: ${formatValue(s.value, s.unit, estimated || s.hedged)}.`
    case "derived": return `${OP_LABELS[s.op]}, ${s.inputs.map(label).join("; ")}: ${formatValue(s.value, s.unit, s.hedged)}.`
    case "qualitative": return `${label(s.subject)} ${RELATION_LABELS[s.relation]} ${s.object.map(label).join("; ")}.`
    case "coverage": return coverageText(ctx.coverage)
    case "framing": return renderFraming(FRAMING.get(s.templateId), { count: ctx.coverage.found.length, questionPhrase: ctx.question })
    case "quote": {
      if (!resolvedSpan) return ""
      return `"${resolvedSpan.quote}" (${resolvedSpan.documentTitle}, p. ${String(resolvedSpan.pageNo)}).`
    }
  }
}

function toReleasedSpanRef(
  span: ResolvedQuoteSpan,
  highlightsByKey?: ReadonlyMap<string, ReleasedSpanHighlight>,
): ReleasedSpanRef {
  const key = `${span.spanId}|${String(span.normStart)}:${String(span.normEnd)}`
  const highlight = highlightsByKey?.get(key)
  return {
    spanId: span.spanId,
    documentId: span.documentId,
    documentVersionId: span.documentVersionId,
    documentTitle: span.documentTitle,
    editionPeriod: span.editionPeriod,
    pageNo: span.pageNo,
    textSha256: span.textSha256,
    normStart: span.normStart,
    normEnd: span.normEnd,
    origStart: span.origStart,
    origEnd: span.origEnd,
    quote: span.quote,
    ...(highlight ? { highlight } : {}),
  }
}

// Coverage names requested and found entity-periods only, never a document the requester cannot see, and never
// turns "missing" into "does not disclose" (AC-70).
export function coverageText(c: PackCoverage): string {
  const parts = [
    c.found.length > 0 ? `Found: ${c.found.join(", ")}.` : "",
    c.missing.length > 0 ? `Not found in the available sources: ${c.missing.join(", ")}.` : "",
    c.inaccessible > 0 ? `${String(c.inaccessible)} sources could not be accessed.` : "",
  ]
  return parts.filter((p) => p !== "").join(" ")
}

function answerState(params: {
  readonly claims: number
  readonly exhibitsCount: number
  readonly coverage: PackCoverage
  readonly exhibitCoverage?: ExhibitCoverage
  readonly capReached?: CapName
}): ReleasedAnswer["state"] {
  if (params.claims === 0 && params.exhibitsCount === 0) return "abstained"
  const missingExhibits = (params.exhibitCoverage?.missingTypes.length ?? 0) > 0
  return params.coverage.missing.length > 0 || missingExhibits || params.capReached ? "partial" : "answered"
}

function collectNumericAndQuoteSupport(verified: VerifiedDraft): {
  readonly byRef: ReadonlyMap<string, NumericClaim>
  readonly verifiedQuotes: readonly VerifiedQuoteSupport[]
} {
  const byRef = new Map<string, NumericClaim>()
  const verifiedQuotes: VerifiedQuoteSupport[] = []
  for (const { sentence, verdict, resolvedSpan } of verified.sentences) {
    if (sentence.kind === "numeric" && verdict.ok) byRef.set(refKey(sentence.ref), sentence)
    if (sentence.kind === "quote" && verdict.ok && resolvedSpan) {
      verifiedQuotes.push({
        quote: resolvedSpan.quote,
        documentTitle: resolvedSpan.documentTitle,
        editionPeriod: resolvedSpan.editionPeriod,
        claimedPeriod: sentence.period,
      })
    }
  }
  return { byRef, verifiedQuotes }
}

export function releaseAnswer(input: {
  readonly askId: string
  readonly verified: VerifiedDraft
  readonly question: string
  readonly coverage: PackCoverage
  readonly requestedPairs?: readonly RequestedEntityPeriod[]
  readonly capReached?: CapName
  readonly clarification?: ClarificationNeed | null
  readonly exhibits?: readonly ExhibitCard[]
  readonly exhibitCoverage?: ExhibitCoverage
  readonly spanHighlights?: ReadonlyMap<string, ReleasedSpanHighlight>
}): ReleasedAnswer {
  const { byRef, verifiedQuotes } = collectNumericAndQuoteSupport(input.verified)
  const effectiveCoverage = reconcileCoverageWithVerifiedQuotes({
    coverage: input.coverage,
    requestedPairs: input.requestedPairs,
    verifiedQuotes,
  })
  const ctx: RenderContext = { byRef, coverage: effectiveCoverage, question: input.question }
  const byReason: Record<WithheldClass, number> = { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 }
  const sentences: ReleasedSentence[] = []
  for (const { sentence, verdict, resolvedSpan } of input.verified.sentences) {
    if (!verdict.ok || (sentence.kind === "quote" && !resolvedSpan)) {
      byReason[verdict.ok ? "no_evidence" : CLASS_OF[verdict.reason]] += 1
      continue
    }
    const spanRefs = resolvedSpan ? [toReleasedSpanRef(resolvedSpan, input.spanHighlights)] : undefined
    sentences.push({
      id: sentence.sentenceId,
      text: renderSentence({ sentence, estimated: verdict.estimated, resolvedSpan }, ctx),
      refs: refsOf(sentence),
      ...(spanRefs ? { spanRefs } : {}),
      estimated: verdict.estimated,
    })
  }
  const claims = sentences.filter((s) => s.refs.length > 0 || (s.spanRefs?.length ?? 0) > 0).length
  const exhibitsCount = input.exhibits?.length ?? 0
  const count = Object.values(byReason).reduce((a, b) => a + b, 0)
  return {
    askId: input.askId as Id<"ask">,
    sentences,
    withheld: { count, byReason },
    coverage: effectiveCoverage,
    state: answerState({
      claims,
      exhibitsCount,
      coverage: effectiveCoverage,
      exhibitCoverage: input.exhibitCoverage,
      capReached: input.capReached,
    }),
    ...(input.capReached ? { capReached: input.capReached } : {}),
    ...(input.clarification ? { clarification: input.clarification } : {}),
    ...(input.exhibits === undefined ? {} : { exhibits: input.exhibits }),
    ...(input.exhibitCoverage === undefined ? {} : { exhibitCoverage: input.exhibitCoverage }),
  }
}

/** Plain text of an answer: released sentences only, then the withheld line. Accepts no string. */
export function answerText(answer: ReleasedAnswer): string {
  const lines = answer.sentences.map((s) => s.text).filter((t): t is string => t !== null)
  if (answer.withheld.count > 0) lines.push(`${withheldLine(answer.withheld)}.`)
  return lines.join(" ")
}
