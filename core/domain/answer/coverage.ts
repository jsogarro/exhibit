import { fail, type PackCoverage, type Verdict } from "./binding"
import type { CoverageClaim } from "./draft.schema"

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted())

/** Coverage is recomputed by code from retrieval and entitlements; the model's copy must equal it (B§4.3). */
export function verifyCoverage(claim: CoverageClaim, coverage: PackCoverage): Verdict {
  const equal = sameSet(claim.requested, coverage.requested)
    && sameSet(claim.found, coverage.found)
    && sameSet(claim.missing, coverage.missing)
    && claim.inaccessible === coverage.inaccessible
  return equal ? { ok: true, estimated: false } : fail("coverage_mismatch")
}
