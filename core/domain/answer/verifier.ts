import { refKey, verifyNumeric, type BoundValue, type EvidencePack, type Verdict, type VerifyOptions } from "./binding"
import { verifyCoverage } from "./coverage"
import { verifyDerived } from "./derived"
import type { AnswerDraft, DraftSentence } from "./draft.schema"
import { verifyQualitative } from "./qualitative"

export type { EvidenceItem, EvidencePack, EvidenceValue, FailReason, PackCoverage, Verdict, VerifyOptions } from "./binding"

export interface VerifiedSentence { readonly sentence: DraftSentence; readonly verdict: Verdict }
export interface VerifiedDraft { readonly sentences: readonly VerifiedSentence[] }

/** `eval/gates.json`: written by the AC-139 run; any table version other than the recorded one reads as fail (D112). */
export interface GatesFile { readonly interpolated: "pass" | "fail"; readonly tableVersion?: string }

export function interpolatedEligibility(gates: GatesFile | undefined, loadedTableVersion: string): boolean {
  return gates?.interpolated === "pass" && gates.tableVersion === loadedTableVersion
}

/** Pure, no I/O: numeric claims first, then the claims built on them. Failed claims are dropped, never repaired. */
export function verifyDraft(draft: AnswerDraft, pack: EvidencePack, opts: VerifyOptions): VerifiedDraft {
  const bound = new Map<string, BoundValue>()
  const numeric = new Map<DraftSentence, Verdict>()
  for (const s of draft.sentences) {
    if (s.kind !== "numeric") continue
    const r = verifyNumeric(s, pack, opts)
    numeric.set(s, r.verdict)
    if (r.bound) bound.set(refKey(s.ref), r.bound)
  }
  const verdictOf = (s: DraftSentence): Verdict => {
    switch (s.kind) {
      case "numeric": return numeric.get(s) ?? { ok: false, reason: "ref_unknown" }
      case "derived": return verifyDerived(s, bound)
      case "qualitative": return verifyQualitative(s, bound, pack.coverage)
      case "coverage": return verifyCoverage(s, pack.coverage)
      case "framing": return { ok: true, estimated: false }
    }
  }
  return { sentences: draft.sentences.map((sentence) => ({ sentence, verdict: verdictOf(sentence) })) }
}
