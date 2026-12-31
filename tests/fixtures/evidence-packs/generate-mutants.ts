import { readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import type { AnswerDraft, NumericClaim } from "../../../core/domain/answer/draft.schema"
import type { EvidencePack, EvidenceValue } from "../../../core/domain/answer/verifier"

export interface GoldPack {
  readonly name: string
  readonly pack: EvidencePack
  readonly draft: AnswerDraft
}

export type MutantKind = "period_swap" | "sign_flip" | "scale_change" | "entity_swap"

export interface Mutant {
  readonly id: string
  readonly kind: MutantKind
  readonly sentenceId: string
  readonly pack: EvidencePack
}

export const MUTANT_KINDS: readonly MutantKind[] = ["period_swap", "sign_flip", "scale_change", "entity_swap"]

export function loadGoldPacks(dir = import.meta.dirname): readonly GoldPack[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .toSorted()
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as GoldPack)
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

function otherPeriod(pack: EvidencePack, current: string | null): string {
  const periods = pack.items.flatMap((i) => i.values.map((v) => v.period)).filter((p): p is string => p !== null)
  return periods.find((p) => p !== current) ?? "1999"
}

function otherEntity(pack: EvidencePack, entity: string): string {
  const labels = pack.items.flatMap((i) => [...i.documentEntities, ...i.values.flatMap((v) => v.headers)])
  return labels.find((l) => !same(l, entity) && /bank|corp|research/i.test(l)) ?? "Mutant Entity"
}

function mutateValue(kind: MutantKind, v: EvidenceValue, ctx: { readonly pack: EvidencePack; readonly claim: NumericClaim }): EvidenceValue {
  switch (kind) {
    case "period_swap":
      return { ...v, period: otherPeriod(ctx.pack, v.period) }
    case "sign_flip":
      return { ...v, value: v.value === null ? null : -v.value }
    case "scale_change":
      return { ...v, scale: v.scale * 1000 }
    case "entity_swap": {
      const swap = otherEntity(ctx.pack, ctx.claim.entity)
      return { ...v, headers: v.headers.map((h) => (same(h, ctx.claim.entity) ? swap : h)) }
    }
  }
}

function citedId(claim: NumericClaim): string | undefined {
  return claim.ref.cellId ?? claim.ref.observationId
}

/** One mutant per (numeric claim, kind): the evidence the claim cites is corrupted; its verdict must flip. */
export function generateMutants(gold: GoldPack): readonly Mutant[] {
  const claims = gold.draft.sentences.filter((s): s is NumericClaim => s.kind === "numeric")
  return claims.flatMap((claim) =>
    MUTANT_KINDS.map((kind) => {
      const entitySwap = kind === "entity_swap"
      const items = gold.pack.items.map((it) => {
        if (it.itemVersionId !== claim.ref.itemVersionId) return it
        const values = it.values.map((v) => (v.id === citedId(claim) ? mutateValue(kind, v, { pack: gold.pack, claim }) : v))
        const documentEntities = entitySwap ? it.documentEntities.map((e) => (same(e, claim.entity) ? otherEntity(gold.pack, claim.entity) : e)) : it.documentEntities
        return { ...it, values, documentEntities }
      })
      return { id: `${gold.name}:${claim.sentenceId}:${kind}`, kind, sentenceId: claim.sentenceId, pack: { ...gold.pack, items } }
    }),
  )
}
