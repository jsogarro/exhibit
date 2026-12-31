export const TABLE_METHODS = ["poppler-grid-vlm", "docling", "vlm-only"] as const

export type TableMethodId = (typeof TABLE_METHODS)[number]

export type TableShippingMethod = "poppler-grid-vlm" | "docling"

export const DOCLING_MIN_GAIN_POINTS = 5

export interface P2bRuleInput {
  readonly tsAccuracyPct: number
  readonly doclingAccuracyPct: number
  readonly wilsonLowerBound: number
  readonly optionalContainer: boolean
}

export interface P2bDecision {
  readonly selected: TableShippingMethod
  readonly gainPoints: number
  readonly reason: "docling_beats_ts_threshold" | "ts_path_default"
}

export function decideP2bMethod(input: P2bRuleInput): P2bDecision {
  const gainPoints = input.doclingAccuracyPct - input.tsAccuracyPct
  const shipDocling =
    gainPoints >= DOCLING_MIN_GAIN_POINTS &&
    input.wilsonLowerBound > 0 &&
    input.optionalContainer

  if (shipDocling) {
    return {
      selected: "docling",
      gainPoints,
      reason: "docling_beats_ts_threshold",
    }
  }
  return {
    selected: "poppler-grid-vlm",
    gainPoints,
    reason: "ts_path_default",
  }
}
