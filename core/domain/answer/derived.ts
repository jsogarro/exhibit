import { claimBase, decimalsOf, dimensionOf, fail, refKey, type BoundValue, type Verdict } from "./binding"
import type { DerivedClaim } from "./draft.schema"

type Recompute = (xs: readonly number[]) => number
const PAIR_OPS: Readonly<Record<"diff" | "pct_change" | "ratio", Recompute>> = {
  diff: ([a, b]) => b - a,
  pct_change: ([a, b]) => ((b - a) / Math.abs(a)) * 100,
  ratio: ([a, b]) => a / b,
}
const SET_OPS: Readonly<Record<"sum" | "mean" | "max" | "min", Recompute>> = {
  sum: (xs) => xs.reduce((s, x) => s + x, 0),
  mean: (xs) => xs.reduce((s, x) => s + x, 0) / xs.length,
  max: (xs) => Math.max(...xs),
  min: (xs) => Math.min(...xs),
}

function resultDimension(op: DerivedClaim["op"], inputDimension: string): string {
  if (op === "pct_change") return "percent"
  return op === "ratio" ? "number" : inputDimension
}

/** Recomputes the stated result from the cited cell values, never from model arithmetic (AC-68, B§4.3). */
export function verifyDerived(claim: DerivedClaim, verified: ReadonlyMap<string, BoundValue>): Verdict {
  const inputs = claim.inputs.map((r) => verified.get(refKey(r)))
  if (inputs.includes(undefined)) return fail("input_unverified")
  const bound = inputs as readonly BoundValue[]
  const dims = new Set(bound.map((b) => b.dimension))
  const [inputDimension] = dims
  const scaleFree = claim.op === "ratio" && claim.unit.scale !== "one"
  if (dims.size !== 1 || scaleFree || dimensionOf(claim.unit.kind, claim.unit.currency) !== resultDimension(claim.op, inputDimension)) {
    return fail("derived_units")
  }
  const isPair = claim.op === "diff" || claim.op === "pct_change" || claim.op === "ratio"
  if (isPair && bound.length !== 2) return fail("derived_value")
  const fn = isPair ? PAIR_OPS[claim.op as keyof typeof PAIR_OPS] : SET_OPS[claim.op as keyof typeof SET_OPS]
  const recomputed = fn(bound.map((b) => b.base))
  if (!Number.isFinite(recomputed)) return fail("derived_value")
  const stated = claimBase(claim.value, claim.unit)
  const precision = claimBase(10 ** -decimalsOf(claim.value), claim.unit)
  const ok = Math.abs(recomputed - stated) <= 0.5 * precision + 1e-9 * Math.max(1, Math.abs(recomputed))
  return ok ? { ok: true, estimated: false } : fail("derived_value")
}
