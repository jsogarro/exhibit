// User-facing and API strings. "verified" stays an internal term; users read "matches the extracted data" (§9.4, D58).
export const USER_STRINGS = {
  released: "matches the extracted data",
  withheldOne: "statement did not match the extracted data",
  withheldMany: "statements did not match the extracted data",
  partial: "Some of the requested data was not found in the available sources.",
  abstained: "Not enough extracted data matched this question.",
  estimated: "about",
  inTrash: "Source in trash",
} as const

export const WITHHELD_CLASS_LABELS = {
  no_evidence: "no evidence",
  ambiguous_binding: "ambiguous binding",
  mismatch: "mismatch",
  source_deleted: "source deleted",
  ineligible_estimate: "estimate not eligible",
} as const

export const OP_LABELS = {
  diff: "Change", pct_change: "Percent change", ratio: "Ratio", sum: "Sum", mean: "Average", max: "Maximum", min: "Minimum",
} as const

export const RELATION_LABELS = {
  above: "is above", below: "is below", rose: "rose from", fell: "fell from", unchanged: "is unchanged from",
  largest: "is the largest of", smallest: "is the smallest of",
} as const

export function withheldLine(withheld: { readonly count: number }): string {
  return `${String(withheld.count)} ${withheld.count === 1 ? USER_STRINGS.withheldOne : USER_STRINGS.withheldMany}`
}
