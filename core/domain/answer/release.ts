import type { Id } from "../ids"
import { refKey, type FailReason, type PackCoverage } from "./binding"
import { SCALES, type DraftSentence, type NumericClaim, type Ref, type Unit } from "./draft.schema"
import { FRAMING, renderFraming } from "./framing"
import { OP_LABELS, RELATION_LABELS, USER_STRINGS, withheldLine } from "./strings"
import type { VerifiedDraft } from "./verifier"

export type WithheldClass = "no_evidence" | "ambiguous_binding" | "mismatch" | "source_deleted" | "ineligible_estimate"
export type CapName = "model_calls" | "retrieval_rounds" | "retries" | "wall_clock" | "budget"

export interface ReleasedSentence {
  readonly id: string
  readonly text: string | null
  readonly refs: readonly Ref[]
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
}

const CLASS_OF: Readonly<Record<FailReason, WithheldClass>> = {
  ref_unknown: "no_evidence", not_entitled: "no_evidence", no_value: "no_evidence", input_unverified: "no_evidence",
  source_deleted: "source_deleted", ambiguous_binding: "ambiguous_binding", ineligible_estimate: "ineligible_estimate",
  binding_entity: "mismatch", binding_metric: "mismatch", binding_period: "mismatch", binding_unit: "mismatch",
  sign: "mismatch", value: "mismatch", exact_on_estimate: "mismatch", derived_units: "mismatch",
  derived_value: "mismatch", relation: "mismatch", coverage_mismatch: "mismatch",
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

function refsOf(s: DraftSentence): readonly Ref[] {
  switch (s.kind) {
    case "numeric": return [s.ref]
    case "derived": return s.inputs
    case "qualitative": return [s.subject, ...s.object]
    case "coverage":
    case "framing": return []
  }
}

interface RenderContext { readonly byRef: ReadonlyMap<string, NumericClaim>; readonly coverage: PackCoverage; readonly question: string }

function renderSentence(s: DraftSentence, estimated: boolean, ctx: RenderContext): string {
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

function answerState(claims: number, coverage: PackCoverage, capReached: CapName | undefined): ReleasedAnswer["state"] {
  if (claims === 0) return "abstained"
  return coverage.missing.length > 0 || capReached ? "partial" : "answered"
}

export function releaseAnswer(input: {
  readonly askId: string
  readonly verified: VerifiedDraft
  readonly question: string
  readonly coverage: PackCoverage
  readonly capReached?: CapName
}): ReleasedAnswer {
  const byRef = new Map<string, NumericClaim>()
  for (const { sentence, verdict } of input.verified.sentences) {
    if (sentence.kind === "numeric" && verdict.ok) byRef.set(refKey(sentence.ref), sentence)
  }
  const ctx: RenderContext = { byRef, coverage: input.coverage, question: input.question }
  const byReason: Record<WithheldClass, number> = { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 }
  const sentences: ReleasedSentence[] = []
  for (const { sentence, verdict } of input.verified.sentences) {
    if (!verdict.ok) {
      byReason[CLASS_OF[verdict.reason]] += 1
      continue
    }
    sentences.push({ id: sentence.sentenceId, text: renderSentence(sentence, verdict.estimated, ctx), refs: refsOf(sentence), estimated: verdict.estimated })
  }
  const claims = sentences.filter((s) => s.refs.length > 0).length
  const count = Object.values(byReason).reduce((a, b) => a + b, 0)
  return {
    askId: input.askId as Id<"ask">,
    sentences,
    withheld: { count, byReason },
    coverage: input.coverage,
    state: answerState(claims, input.coverage, input.capReached),
    ...(input.capReached ? { capReached: input.capReached } : {}),
  }
}

/** Plain text of an answer: released sentences only, then the withheld line. Accepts no string. */
export function answerText(answer: ReleasedAnswer): string {
  const lines = answer.sentences.map((s) => s.text).filter((t): t is string => t !== null)
  if (answer.withheld.count > 0) lines.push(`${withheldLine(answer.withheld)}.`)
  return lines.join(" ")
}
