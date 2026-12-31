import type { ModelPrice } from "../../domain/ai/rule-table"
import type { CostSource } from "../ports/gateway"

export function usdToMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) {
    return 0
  }
  return Math.round(usd * 1_000_000)
}

export function resolveCallCost(params: {
  readonly providerCostUsd: number | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly audioMs: number | null
  readonly price: ModelPrice | undefined
  readonly costCeilingUsd: number
}): { readonly costMicros: number; readonly costSource: CostSource } {
  if (params.providerCostUsd !== null && Number.isFinite(params.providerCostUsd) && params.providerCostUsd >= 0) {
    return { costMicros: usdToMicros(params.providerCostUsd), costSource: "provider" }
  }

  const price = params.price
  if (price) {
    const inTok = params.inputTokens ?? 0
    const outTok = params.outputTokens ?? 0
    if (inTok > 0 || outTok > 0) {
      const tokenUsd =
        (inTok / 1_000_000) * price.inputPerMTokUsd +
        (outTok / 1_000_000) * price.outputPerMTokUsd
      return { costMicros: usdToMicros(tokenUsd), costSource: "estimated" }
    }
    if (params.audioMs && params.audioMs > 0 && price.perSecondUsd !== undefined) {
      return {
        costMicros: usdToMicros((params.audioMs / 1_000) * price.perSecondUsd),
        costSource: "estimated",
      }
    }
  }

  // Fallback to the rule row's price ceiling (e.g. TTS audio/wav with no usage.cost field)
  return { costMicros: usdToMicros(params.costCeilingUsd), costSource: "estimated" }
}
