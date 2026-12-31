export interface DensityProfile {
  readonly version: string
  readonly placeholder: boolean
  readonly medianItemsPerPage: number
  readonly p95ItemsPerPage: number
}

export interface IngestPricing {
  readonly stage1PerPageMicros: number
  readonly stage1FallbackHopsMicros: readonly number[]
  readonly stage2MedianPerItemMicros: number
  readonly stage2FallbackHopsMicros: readonly number[]
  readonly stage1CallsPerPage?: number
  readonly stage2CallsPerItem?: number
}

export type PriceProvider = () => IngestPricing

export interface IngestEstimate {
  readonly pages: number
  readonly calls: number
  readonly costMicrosLow: number
  readonly costMicrosHigh: number
  readonly lowUsd: number
  readonly highUsd: number
  readonly densityVersion: string
  readonly placeholder: boolean
}

export const DEFAULT_INGEST_PRICING: IngestPricing = {
  stage1PerPageMicros: 3_000,
  stage1FallbackHopsMicros: [5_000],
  stage2MedianPerItemMicros: 6_000,
  stage2FallbackHopsMicros: [10_000, 15_000],
  stage1CallsPerPage: 1,
  stage2CallsPerItem: 1,
}

export function computeBudgetMicros(approvedHighMicros: number): number {
  return Math.round((approvedHighMicros * 125) / 100)
}

export function estimateIngestCost(
  pages: number,
  densities: DensityProfile,
  getPrices: PriceProvider,
): IngestEstimate {
  const prices = getPrices()
  const stage1Calls = prices.stage1CallsPerPage ?? 1
  const stage2Calls = prices.stage2CallsPerItem ?? 1

  const stage1WorstPerPage =
    prices.stage1PerPageMicros +
    prices.stage1FallbackHopsMicros.reduce((sum, hop) => sum + hop, 0)
  const stage2WorstPerItem =
    prices.stage2MedianPerItemMicros +
    prices.stage2FallbackHopsMicros.reduce((sum, hop) => sum + hop, 0)

  const lowPerPage =
    prices.stage1PerPageMicros + densities.medianItemsPerPage * prices.stage2MedianPerItemMicros
  const highPerPage =
    stage1WorstPerPage + densities.p95ItemsPerPage * stage2WorstPerItem

  const costMicrosLow = Math.round(pages * lowPerPage)
  const costMicrosHigh = Math.round(pages * highPerPage)
  const calls = Math.max(
    1,
    Math.round(pages * (stage1Calls + densities.medianItemsPerPage * stage2Calls)),
  )

  return {
    pages,
    calls,
    costMicrosLow,
    costMicrosHigh,
    lowUsd: costMicrosLow / 1_000_000,
    highUsd: costMicrosHigh / 1_000_000,
    densityVersion: densities.version,
    placeholder: densities.placeholder,
  }
}
