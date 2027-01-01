import type { PageSpanOffsetRun } from "../search/page-text-norm"
import { SCALES, type NumericClaim, type Ref, type Unit } from "./draft.schema"

export type ClarificationReason = "ambiguous_series" | "ambiguous_entity" | "ambiguous_period" | "ambiguous_source"

export interface ClarificationNeed {
  readonly reason: ClarificationReason
  readonly prompt: string
  readonly candidates: readonly string[]
  readonly source: "planner" | "scope_ambiguity"
}

export interface EvidencePageSpan {
  readonly spanId: string
  readonly documentId: string
  readonly documentVersionId: string
  readonly documentTitle: string
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly spanIndex: number
  readonly textSha256: string
  readonly normStart: number
  readonly normEnd: number
  readonly origStart: number
  readonly origEnd: number
  readonly offsetMap: readonly PageSpanOffsetRun[]
  readonly text: string
  readonly entitled: boolean
  readonly suspect: boolean
  readonly sourceDeleted: boolean
}

export interface PageTextCoverageSummary {
  readonly indexedPages: number
  readonly blankPages: number
  readonly scanNoTextPages: number
  readonly missingTextPages: number
  readonly failedImportPages: number
}

/** One addressable value in an evidence pack: a table cell or a chart observation, with its resolved headers. */
export interface EvidenceValue {
  readonly id: string
  readonly value: number | null
  readonly scale: number
  readonly unitKind: Unit["kind"] | null
  readonly currency: string | null
  readonly status: "labelled" | "interpolated" | "unresolved"
  readonly errorAbs: number | null
  readonly axisSpan: number | null
  readonly headers: readonly string[]
  readonly period: string | null
}

export interface EvidenceItem {
  readonly itemId?: string
  readonly itemVersionId: string
  readonly documentVersionId: string
  readonly documentId: string
  readonly kind?: "chart" | "table"
  readonly pageNo?: number
  readonly entitled: boolean
  readonly suspect: boolean
  readonly sourceDeleted: boolean
  readonly title: string
  readonly documentEntities: readonly string[]
  readonly cropUrl: string
  readonly values: readonly EvidenceValue[]
}

export interface PackCoverage {
  readonly requested: readonly string[]
  readonly found: readonly string[]
  readonly missing: readonly string[]
  readonly inaccessible: number
  readonly excludedSuspect: readonly string[]
}

export interface EvidencePack {
  readonly items: readonly EvidenceItem[]
  readonly pageSpans?: readonly EvidencePageSpan[]
  readonly coverage: PackCoverage
  readonly pageTextCoverage?: PageTextCoverageSummary
  readonly clarification?: ClarificationNeed | null
}

export type FailReason =
  | "ref_unknown" | "not_entitled" | "source_deleted" | "no_value" | "suspect_source"
  | "binding_entity" | "binding_metric" | "binding_period" | "binding_unit" | "ambiguous_binding"
  | "sign" | "value" | "exact_on_estimate" | "ineligible_estimate"
  | "input_unverified" | "derived_units" | "derived_value" | "relation" | "coverage_mismatch"
  | "quote_mismatch" | "span_offsets" | "span_digest_mismatch" | "paraphrase_disabled"

export type Verdict = { readonly ok: true; readonly estimated: boolean } | { readonly ok: false; readonly reason: FailReason }
export const fail = (reason: FailReason): Verdict => ({ ok: false, reason })

export interface VerifyOptions { readonly interpolatedEligible: boolean }

/** A bound value: the cited cell in a common base (currency × scale, percent points, plain numbers). */
export interface BoundValue { readonly base: number; readonly dimension: string; readonly period: string }

const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
const normPeriod = (s: string) => norm(s).replace(/^fy\s*/, "")

function contains(candidate: string, wanted: string): boolean {
  const c = ` ${norm(candidate)} `
  const w = norm(wanted)
  return w.length > 0 && c.includes(` ${w} `)
}

const matchesAny = (wanted: string, candidates: readonly string[]) => candidates.some((c) => contains(c, wanted))
const bpFactor = (kind: Unit["kind"] | null) => (kind === "bp" ? 0.01 : 1)

export function dimensionOf(kind: Unit["kind"] | null, currency: string | null | undefined): string {
  if (kind === "percent" || kind === "bp") return "percent"
  return kind === "currency" ? `currency:${currency ?? "?"}` : "number"
}

export function claimBase(value: number, unit: Unit): number {
  return value * SCALES[unit.scale] * bpFactor(unit.kind)
}

const valueBase = (v: EvidenceValue) => (v.value ?? Number.NaN) * v.scale * bpFactor(v.unitKind)

export function decimalsOf(x: number): number {
  const [, frac = ""] = String(x).split(".")
  return frac.length
}

export function resolveRef(pack: EvidencePack, ref: Ref): { item: EvidenceItem; value: EvidenceValue } | FailReason {
  const item = pack.items.find((i) => i.itemVersionId === ref.itemVersionId && i.documentVersionId === ref.documentVersionId)
  if (!item) return "ref_unknown"
  if (!item.entitled) return "not_entitled"
  if (item.sourceDeleted) return "source_deleted"
  const id = ref.cellId ?? ref.observationId
  const value = item.values.find((v) => v.id === id)
  if (!value) return "ref_unknown"
  return value.value === null || value.status === "unresolved" ? "no_value" : { item, value }
}

function bindingFailure(claim: NumericClaim, item: EvidenceItem, v: EvidenceValue): FailReason | null {
  if (!matchesAny(claim.entity, [...v.headers, ...item.documentEntities])) return "binding_entity"
  // The item title names the metric only for a value without headers: a table title spans all of its rows.
  if (!matchesAny(claim.metric, v.headers.length > 0 ? v.headers : [item.title])) return "binding_metric"
  if (v.period === null || normPeriod(v.period) !== normPeriod(claim.period)) return "binding_period"
  if (dimensionOf(claim.unit.kind, claim.unit.currency) !== dimensionOf(v.unitKind ?? "number", v.currency)) return "binding_unit"
  return null
}

function isAmbiguous(claim: NumericClaim, item: EvidenceItem, cited: EvidenceValue): boolean {
  return item.values.some((v) => v !== cited && v.value !== null && valueBase(v) !== valueBase(cited) && bindingFailure(claim, item, v) === null)
}

// Interpolated (chart-read) values: hedge required, tolerance max(error_abs, 1 % of axis span), and released only
// while gates.json passes the loaded table (D58, D112).
function interpolatedVerdict(claim: NumericClaim, v: EvidenceValue, opts: VerifyOptions): Verdict {
  if (!claim.hedged) return fail("exact_on_estimate")
  if (v.errorAbs === null) return fail("ineligible_estimate")
  const tol = Math.max(v.errorAbs, 0.01 * (v.axisSpan ?? 0)) * v.scale * bpFactor(v.unitKind)
  if (Math.abs(claimBase(claim.value, claim.unit) - valueBase(v)) > tol * (1 + 1e-9)) return fail("value")
  return opts.interpolatedEligible ? { ok: true, estimated: true } : fail("ineligible_estimate")
}

function valueVerdict(claim: NumericClaim, v: EvidenceValue, opts: VerifyOptions): Verdict {
  const stated = claimBase(claim.value, claim.unit)
  const actual = valueBase(v)
  if (Math.sign(stated) !== Math.sign(actual)) return fail("sign")
  if (v.status === "interpolated") return interpolatedVerdict(claim, v, opts)
  const diff = Math.abs(stated - actual)
  const precision = claimBase(10 ** -decimalsOf(claim.value), claim.unit)
  const tol = claim.hedged ? 0.5 * precision : 0
  return diff <= tol + 1e-9 * Math.max(1, Math.abs(actual)) ? { ok: true, estimated: false } : fail("value")
}

/** Numeric claim: ref resolves and is entitled, binds to headers and metadata, then sign and value (B§4.3). */
export function verifyNumeric(claim: NumericClaim, pack: EvidencePack, opts: VerifyOptions): { verdict: Verdict; bound?: BoundValue } {
  const resolved = resolveRef(pack, claim.ref)
  if (typeof resolved === "string") return { verdict: fail(resolved) }
  const { item, value } = resolved
  const binding = bindingFailure(claim, item, value)
  if (binding) return { verdict: fail(binding) }
  if (isAmbiguous(claim, item, value)) return { verdict: fail("ambiguous_binding") }
  const verdict = valueVerdict(claim, value, opts)
  const bound = { base: valueBase(value), dimension: dimensionOf(value.unitKind ?? "number", value.currency), period: normPeriod(value.period ?? "") }
  return verdict.ok ? { verdict, bound } : { verdict }
}

export function refKey(ref: Ref): string {
  return `${ref.documentVersionId}|${ref.itemVersionId}|${ref.cellId ?? ""}|${ref.observationId ?? ""}`
}
