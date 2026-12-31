import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { z } from "zod"

// Production chart methods: M1 = Path V (vector paths, no model), M3 = Path V values with model-named series, path-i = model helper call.
export const STAGE2_CHART_METHODS = ["M1", "M3", "path-i"] as const
export type Stage2ChartMethod = (typeof STAGE2_CHART_METHODS)[number]

const ChartEntrySchema = z
  .object({ method: z.enum(STAGE2_CHART_METHODS), model: z.string().min(1).nullable() })
  .strict()
  .refine((e) => (e.method === "M1") === (e.model === null), "M1 names no model; M3 and path-i name the model they were selected with")
export type ChartSelectionEntry = z.infer<typeof ChartEntrySchema>

export const ExtractionSelectionSchema = z
  .object({
    schemaVersion: z.literal("cs.extraction-selection/1"),
    record: z.string().min(1),
    promptShas: z.record(z.string(), z.string()),
    schemaShas: z.record(z.string(), z.string()),
    tables: z.object({ method: z.literal("poppler-grid"), verdict: z.enum(["poppler-grid-vlm", "vlm-only", "docling"]) }).strict(),
    charts: z.object({ default: ChartEntrySchema }).catchall(ChartEntrySchema),
  })
  .strict()
export type ExtractionSelection = z.infer<typeof ExtractionSelectionSchema>

export const SELECTION_PATH = path.join("extraction", "selection.json")

export function loadExtractionSelection(configDir: string): ExtractionSelection {
  return ExtractionSelectionSchema.parse(JSON.parse(readFileSync(path.join(configDir, SELECTION_PATH), "utf8")))
}

export function hasExtractionSelection(configDir: string): boolean {
  return existsSync(path.join(configDir, SELECTION_PATH))
}

export type P2bVerdict = ExtractionSelection["tables"]["verdict"]

export interface TableMethodChoice {
  readonly method: "poppler-grid-vlm" | "vlm-only"
  // Set when the verdict names a method v1 does not ship; the release log records it for v1.x.
  readonly loggedForV1x: string | null
}

export function tableMethodForVerdict(verdict: P2bVerdict, accuracyPct: Readonly<Record<string, number>>): TableMethodChoice {
  if (verdict !== "docling") return { method: verdict, loggedForV1x: null }
  const best = (accuracyPct["vlm-only"] ?? -1) > (accuracyPct["poppler-grid-vlm"] ?? -1) ? "vlm-only" : "poppler-grid-vlm"
  return { method: best, loggedForV1x: `P2b verdict docling; v1 ships ${best}, docling is logged for v1.x` }
}

export function chartEntryFor(selection: ExtractionSelection, shape: string | null): ChartSelectionEntry {
  return (shape === null ? undefined : selection.charts[shape]) ?? selection.charts.default
}
