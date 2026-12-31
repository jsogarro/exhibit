import { fail, refKey, type BoundValue, type PackCoverage, type Verdict } from "./binding"
import type { QualitativeClaim } from "./draft.schema"

const EPS = 1e-9

function holds(relation: QualitativeClaim["relation"], s: BoundValue, objects: readonly BoundValue[]): boolean {
  const [o] = objects
  switch (relation) {
    case "above": return s.base > o.base + EPS
    case "below": return s.base < o.base - EPS
    case "unchanged": return Math.abs(s.base - o.base) <= EPS
    case "rose": return s.period > o.period && s.base > o.base + EPS
    case "fell": return s.period > o.period && s.base < o.base - EPS
    case "largest": return objects.every((x) => s.base >= x.base)
    case "smallest": return objects.every((x) => s.base <= x.base)
  }
}

/** A relation is released only when code recomputes it from verified values (§9.4: no judge in v1). */
export function verifyQualitative(claim: QualitativeClaim, verified: ReadonlyMap<string, BoundValue>, coverage: PackCoverage): Verdict {
  const subject = verified.get(refKey(claim.subject))
  const objects = claim.object.map((r) => verified.get(refKey(r)))
  if (!subject || objects.includes(undefined)) return fail("input_unverified")
  const bound = objects as readonly BoundValue[]
  if (bound.some((o) => o.dimension !== subject.dimension)) return fail("derived_units")
  // "largest" over an incomplete set would assert something about the missing members.
  const setIncomplete = (claim.relation === "largest" || claim.relation === "smallest") && coverage.missing.length > 0
  return !setIncomplete && holds(claim.relation, subject, bound) ? { ok: true, estimated: false } : fail("relation")
}
