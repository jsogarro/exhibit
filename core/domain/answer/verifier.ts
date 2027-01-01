import { refKey, verifyNumeric, type BoundValue, type EvidencePack, type Verdict, type VerifyOptions } from "./binding"
import { verifyCoverage } from "./coverage"
import { verifyDerived } from "./derived"
import type { AnswerDraft, ChatAnswerDraft, ChatDraftSentence } from "./draft.schema"
import { verifyQualitative } from "./qualitative"
import { verifyQuote, type ResolvedQuoteSpan } from "./quote"

export type { EvidenceItem, EvidencePack, EvidenceValue, FailReason, PackCoverage, Verdict, VerifyOptions } from "./binding"
export type { ResolvedQuoteSpan } from "./quote"

export interface VerifiedSentence {
  readonly sentence: ChatDraftSentence
  readonly verdict: Verdict
  readonly resolvedSpan?: ResolvedQuoteSpan
}
export interface VerifiedDraft { readonly sentences: readonly VerifiedSentence[] }

/** `eval/gates.json`: written by the AC-139 run; any table version other than the recorded one reads as fail (D112). */
export interface GatesFile {
  readonly interpolated: "pass" | "fail"
  readonly paraphrase?: "pass" | "fail"
  readonly tableVersion?: string
}

export function interpolatedEligibility(gates: GatesFile | undefined, loadedTableVersion: string): boolean {
  return gates?.interpolated === "pass" && gates.tableVersion === loadedTableVersion
}

/** Free prose paraphrase stays disabled until a labelled support eval passes for the exact route table version. */
export function paraphraseEligibility(gates: GatesFile | undefined, loadedTableVersion: string): boolean {
  return gates?.paraphrase === "pass" && gates.tableVersion === loadedTableVersion
}

/** Pure, no I/O: numeric claims first, then the claims built on them. Failed claims are dropped, never repaired. */
export function verifyDraft(draft: AnswerDraft | ChatAnswerDraft, pack: EvidencePack, opts: VerifyOptions): VerifiedDraft {
  const bound = new Map<string, BoundValue>()
  const numeric = new Map<ChatDraftSentence, Verdict>()
  for (const s of draft.sentences) {
    if (s.kind !== "numeric") continue
    const r = verifyNumeric(s, pack, opts)
    numeric.set(s, r.verdict)
    if (r.bound) bound.set(refKey(s.ref), r.bound)
  }
  const verifySentence = (sentence: ChatDraftSentence): VerifiedSentence => {
    switch (sentence.kind) {
      case "numeric": return { sentence, verdict: numeric.get(sentence) ?? { ok: false, reason: "ref_unknown" } }
      case "derived": return { sentence, verdict: verifyDerived(sentence, bound) }
      case "qualitative": return { sentence, verdict: verifyQualitative(sentence, bound, pack.coverage) }
      case "coverage": return { sentence, verdict: verifyCoverage(sentence, pack.coverage) }
      case "framing": return { sentence, verdict: { ok: true, estimated: false } }
      case "quote": {
        const res = verifyQuote(sentence, pack)
        return res.resolvedSpan ? { sentence, verdict: res.verdict, resolvedSpan: res.resolvedSpan } : { sentence, verdict: res.verdict }
      }
    }
  }
  return { sentences: draft.sentences.map(verifySentence) }
}
