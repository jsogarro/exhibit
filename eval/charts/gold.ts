import { z } from "zod"

import { CHART_SHAPES } from "../../core/domain/charts/inputs"

export const GoldRefSchema = z
  .object({
    docSha256: z.string().regex(/^[0-9a-f]{64}$/),
    page: z.number().int().min(1),
    regionOrdinal: z.number().int().min(0),
    titleFingerprint: z.string().min(1),
  })
  .strict()

export type GoldRef = z.infer<typeof GoldRefSchema>

const GoldAxisSchema = z
  .object({
    label: z.string().min(1),
    unit: z.string().nullable().optional(),
    span: z.number().positive(),
  })
  .strict()

const GoldPointSchema = z
  .object({
    x: z.union([z.string(), z.number()]),
    y: z.number().nullable(),
    labelled: z.boolean(),
  })
  .strict()

const GoldSeriesSchema = z
  .object({
    name: z.string().min(1),
    axis: z.enum(["left", "right", "none"]),
    mark: z.string().optional(),
    points: z.array(GoldPointSchema).min(1),
  })
  .strict()

export const GoldChartSchema = z
  .object({
    ref: GoldRefSchema,
    shape: z.enum(CHART_SHAPES),
    origin: z.enum(["vector", "raster"]),
    hasPrintedLabels: z.boolean(),
    axes: z
      .object({
        x: z.object({ label: z.string().min(1), unit: z.string().nullable().optional() }).strict(),
        yLeft: GoldAxisSchema.optional(),
        yRight: GoldAxisSchema.optional(),
      })
      .strict(),
    series: z.array(GoldSeriesSchema).min(1),
  })
  .strict()

export type GoldChart = z.infer<typeof GoldChartSchema>

export function parseGoldChart(raw: unknown): GoldChart {
  return GoldChartSchema.parse(raw)
}
