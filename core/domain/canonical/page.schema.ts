import { z } from "zod"

import { ID_REGEX, type Id, type Prefix } from "../ids"

export const CANONICAL_PAGE_SCHEMA_NAME = "cs.extraction.page"
export const CANONICAL_PAGE_SCHEMA_VERSION = 1
export const CANONICAL_PAGE_SCHEMA_ID = `${CANONICAL_PAGE_SCHEMA_NAME}/${String(CANONICAL_PAGE_SCHEMA_VERSION)}`

export function prefixedIdSchema<P extends Prefix>(prefix: P) {
  return z
    .string()
    .refine(
      (v) => v.startsWith(`${prefix}_`) && ID_REGEX.test(v),
      `must be a valid ${prefix}_ ULID`,
    ) as unknown as z.ZodType<Id<P>>
}

export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex chars")

export const NormBoxSchema = z
  .object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })
  .strict()
export type CanonicalBox = z.infer<typeof NormBoxSchema>

export const ProvenanceMethodSchema = z.enum([
  "vector_path", "text_layer", "vlm", "vlm_second_read", "human",
])
export type ProvenanceMethod = z.infer<typeof ProvenanceMethodSchema>

export const MODEL_PROVENANCE_METHODS: ReadonlySet<ProvenanceMethod> = new Set([
  "vlm", "vlm_second_read",
])

export const RawProvenanceSchema = z
  .object({
    method: ProvenanceMethodSchema.optional(),
    callId: z.string().min(1).optional(),
    ruleId: z.string().min(1).optional(),
    modelActual: z.string().min(1).optional(),
    modelRequested: z.string().min(1).optional(),
    promptSha: z.string().min(1).optional(),
  })
  .strict()
export type CanonicalProvenance = z.infer<typeof RawProvenanceSchema>

export const UnitSchema = z
  .object({
    symbol: z.string(),
    scale: z.union([z.literal(1), z.literal(1e3), z.literal(1e6), z.literal(1e9), z.literal(1e12)]),
    currency: z.string().min(1).optional(),
    kind: z.enum(["currency", "percent", "bp", "index", "count", "ratio", "other"]),
  })
  .strict()
export type CanonicalUnit = z.infer<typeof UnitSchema>

export const PeriodSchema = z
  .object({
    start: z.string().min(1).optional(),
    end: z.string().min(1),
    granularity: z.enum(["day", "week", "month", "quarter", "year", "point"]),
    label: z.string().min(1),
  })
  .strict()
export type CanonicalPeriod = z.infer<typeof PeriodSchema>

export const ObservationStatusSchema = z.enum(["labelled", "interpolated", "unresolved"])
export type ObservationStatus = z.infer<typeof ObservationStatusSchema>

export const ErrorBasisSchema = z.enum(["pixel_resolution", "calibration_residual", "model_estimate"])
export type ErrorBasis = z.infer<typeof ErrorBasisSchema>

export const TextLayerCheckSchema = z.enum(["match", "mismatch", "no_text_layer"])
export type TextLayerCheck = z.infer<typeof TextLayerCheckSchema>

export const CanonicalCellSchema = z
  .object({
    id: z.string().min(1),
    row: z.number().int().nonnegative(),
    col: z.number().int().nonnegative(),
    rowSpan: z.number().int().positive(),
    colSpan: z.number().int().positive(),
    text: z.string(),
    value: z.number().nullable(),
    sign: z.enum(["pos", "neg", "zero", "na"]),
    unit: UnitSchema.nullable(),
    rowHeaderIds: z.array(z.string().min(1)),
    colHeaderIds: z.array(z.string().min(1)),
    period: PeriodSchema.nullable(),
    isHeader: z.boolean(),
    isTotal: z.boolean(),
    isEstimateInSource: z.boolean(),
    footnoteRefs: z.array(z.string()),
    bbox: NormBoxSchema.nullable().optional(),
    status: ObservationStatusSchema.optional(),
    textLayer: TextLayerCheckSchema.nullable().optional(),
    prov: RawProvenanceSchema.nullable().optional(),
  })
  .strict()
export type CanonicalCell = z.infer<typeof CanonicalCellSchema>

export const CanonicalObservationSchema = z
  .object({
    id: z.string().min(1),
    x: z
      .object({
        kind: z.enum(["time", "category", "number"]),
        value: z.union([z.string(), z.number()]),
        label: z.string().optional(),
        period: PeriodSchema.optional(),
      })
      .strict(),
    y: z.number().nullable(),
    yText: z.string().nullable().optional(),
    yLow: z.number().optional(),
    yHigh: z.number().optional(),
    status: ObservationStatusSchema,
    error_abs: z.number().nonnegative().nullable().optional(),
    error_basis: ErrorBasisSchema.nullable().optional(),
    textLayer: TextLayerCheckSchema.nullable().optional(),
    axisId: z.string().min(1),
    bbox: NormBoxSchema.nullable().optional(),
    prov: RawProvenanceSchema.nullable().optional(),
  })
  .strict()
export type CanonicalObservation = z.infer<typeof CanonicalObservationSchema>

export const CanonicalAxisSchema = z
  .object({
    id: z.string().min(1),
    role: z.enum(["x", "x_secondary", "y_left", "y_right"]),
    panel: z.number().int().nonnegative().default(0),
    scale: z.enum(["linear", "log", "inverted", "categorical", "time"]),
    label: z.string(),
    unit: UnitSchema.nullable(),
    min: z.number().nullable().optional(),
    max: z.number().nullable().optional(),
    ticks: z.array(z.object({ text: z.string(), value: z.number().nullable(), bbox: NormBoxSchema }).strict()),
    calibration: z.object({ residualPx: z.number().nonnegative(), nTicks: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict()
export type CanonicalAxis = z.infer<typeof CanonicalAxisSchema>

export const CanonicalSeriesSchema = z
  .object({
    id: prefixedIdSchema("ser"),
    ordinal: z.number().int().nonnegative(),
    name: z.string().min(1),
    legendLabel: z.string().nullable().optional(),
    legendBbox: NormBoxSchema.nullable().optional(),
    axisId: z.string().min(1),
    panel: z.number().int().nonnegative().default(0),
    mark: z.enum(["line", "bar", "area", "scatter", "band"]),
    stackGroup: z.string().nullable().optional(),
    color: z.string().optional(),
    unit: UnitSchema.nullable().optional(),
    observations: z.array(CanonicalObservationSchema),
  })
  .strict()
export type CanonicalSeries = z.infer<typeof CanonicalSeriesSchema>

export const CanonicalChartSchema = z
  .object({
    chartType: z.enum(["line", "bar", "stacked_bar", "area", "scatter", "pie", "dual_axis", "combo", "other"]),
    panelCount: z.number().int().positive().default(1),
    stacking: z.enum(["none", "stacked", "percent"]).nullable().optional(),
    xKind: z.enum(["time", "category", "numeric"]).nullable().optional(),
    extractionMethod: z.enum(["vector_path", "vlm", "data_labels", "mixed", "none"]),
    precisionNote: z.string().nullable().optional(),
    axes: z.array(CanonicalAxisSchema),
    series: z.array(CanonicalSeriesSchema),
  })
  .strict()
export type CanonicalChart = z.infer<typeof CanonicalChartSchema>

export const CanonicalTableSchema = z
  .object({
    nRows: z.number().int().positive(),
    nCols: z.number().int().positive(),
    headerRows: z.number().int().nonnegative(),
    headerCols: z.number().int().nonnegative(),
    unitNote: z.string().nullable().optional(),
    extractionMethod: z.enum(["text_layer", "vlm", "ocr", "mixed", "none"]),
    continuesFrom: prefixedIdSchema("itv").nullable().optional(),
    continuesTo: prefixedIdSchema("itv").nullable().optional(),
    cells: z.array(CanonicalCellSchema),
  })
  .strict()
export type CanonicalTable = z.infer<typeof CanonicalTableSchema>

export const CanonicalWarningSchema = z
  .object({ pageNo: z.number().int().positive(), ordinal: z.number().int().nonnegative().optional(), reason: z.string().min(1), message: z.string().min(1) })
  .strict()
export type CanonicalWarning = z.infer<typeof CanonicalWarningSchema>

export const CanonicalItemSchema = z
  .object({
    itemId: prefixedIdSchema("itm"),
    itemVersionId: prefixedIdSchema("itv"),
    pageNo: z.number().int().positive(),
    ordinal: z.number().int().nonnegative(),
    kind: z.enum(["chart", "table"]),
    bbox: NormBoxSchema,
    title: z.string(),
    titlePrinted: z.boolean(),
    caption: z.string().nullable().optional(),
    figureLabel: z.string().nullable().optional(),
    parentFigureTitle: z.string().nullable().optional(),
    panelLabel: z.string().nullable().optional(),
    sourceLine: z.string().nullable().optional(),
    footnotes: z.array(z.object({ id: z.string(), text: z.string() }).strict()).default([]),
    summary: z.string(),
    searchText: z.string(),
    cropSha256: Sha256HexSchema.nullable().optional(),
    cropIsPageFallback: z.boolean().default(false),
    extractionMethod: z.string().min(1),
    extractionStatus: z.enum(["complete", "partial", "figures_only"]),
    confidence: z.enum(["high", "medium", "low"]).nullable().optional(),
    provenanceBadge: z.enum(["all_labelled", "mixed", "all_interpolated", "unresolved"]).nullable().optional(),
    injectionSuspect: z.boolean().default(false),
    chart: CanonicalChartSchema.optional(),
    table: CanonicalTableSchema.optional(),
    warnings: z.array(CanonicalWarningSchema).default([]),
  })
  .strict()
export type CanonicalItem = z.infer<typeof CanonicalItemSchema>

export const PageStatusSchema = z.enum(["pending", "ok", "blank", "partial", "refused", "failed", "skipped"])
export type PageStatus = z.infer<typeof PageStatusSchema>

export const CanonicalPageSchema = z
  .object({
    schema: z.string().regex(/^cs\.extraction\.page\/\d+$/, "must be cs.extraction.page/<n>"),
    schemaVersion: z.number().int().positive(),
    workspaceId: prefixedIdSchema("ws"),
    documentId: prefixedIdSchema("doc"),
    documentVersionId: prefixedIdSchema("dv"),
    pageNo: z.number().int().positive(),
    widthPt: z.number().positive().nullable().optional(),
    heightPt: z.number().positive().nullable().optional(),
    rotation: z.number().int().default(0),
    hasText: z.boolean(),
    textSha256: Sha256HexSchema.nullable().optional(),
    imageSha256: Sha256HexSchema.nullable().optional(),
    renderSha256: Sha256HexSchema.nullable().optional(),
    status: PageStatusSchema,
    failureReason: z.string().nullable().optional(),
    itemsDropped: z.number().int().nonnegative().default(0),
    extractorFingerprint: z.string().min(1),
    routePolicyVersion: z.string().min(1),
    warnings: z.array(CanonicalWarningSchema).default([]),
    items: z.array(CanonicalItemSchema),
  })
  .strict()
export type CanonicalPage = z.infer<typeof CanonicalPageSchema>
