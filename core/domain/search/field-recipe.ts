export const LEGACY_FIELD_RECIPE = "v1"
export const SHIPPED_FIELD_RECIPE = "v2"

const FTS_COLUMNS_V1 = [
  "title",
  "caption",
  "series_names",
  "axis_labels",
  "headers",
  "cells",
  "summary",
  "page_context",
  "text",
] as const

const FTS_COLUMNS_V2 = [
  "title",
  "caption",
  "series_names",
  "axis_labels",
  "headers",
  "cells",
  "summary",
  "page_context",
  "doc_metadata",
  "text",
] as const

export const FTS_BM25_WEIGHTS_V1 = [5.0, 3.0, 3.0, 2.0, 3.0, 4.0, 1.0, 0.5, 1.0] as const
export const FTS_BM25_WEIGHTS_V2 = [5.0, 3.0, 3.0, 2.0, 3.0, 4.0, 1.0, 0.5, 1.5, 1.0] as const

export function ftsColumnsForRecipe(recipe: string): readonly string[] {
  return recipe === LEGACY_FIELD_RECIPE ? FTS_COLUMNS_V1 : FTS_COLUMNS_V2
}
