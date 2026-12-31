import { z } from "zod"

export const CHART_SHAPES = [
  "line",
  "bar",
  "stacked_bar",
  "area",
  "scatter",
  "pie",
  "dual_axis",
  "combo",
] as const

export type ChartShape = (typeof CHART_SHAPES)[number]

export interface PlotlyFigure {
  readonly data: readonly Record<string, unknown>[]
  readonly layout: Readonly<Record<string, unknown>>
}

export interface PlotHelper<S extends ChartShape, I> {
  readonly shape: S
  readonly input: z.ZodType<I>
  build(i: I): PlotlyFigure
}

const AxisScaleSchema = z.enum(["linear", "log", "category", "date"])

const AxisSpecSchema = z
  .object({
    label: z.string().min(1),
    unit: z.string().nullable().optional(),
    scale: AxisScaleSchema.optional(),
  })
  .strict()

const XValueSchema = z.union([z.string(), z.number()])
const YValueSchema = z.number().nullable()
const LabelledIndicesSchema = z.array(z.number().int().nonnegative()).optional()
const XY_LENGTH_ERROR = "x and y arrays must have equal length"

const XYSeriesSchema = z
  .object({
    name: z.string().min(1),
    x: z.array(XValueSchema).min(1),
    y: z.array(YValueSchema).min(1),
    unit: z.string().nullable().optional(),
    labelledIndices: LabelledIndicesSchema,
  })
  .strict()
  .refine((s) => s.x.length === s.y.length, XY_LENGTH_ERROR)

const ScatterSeriesSchema = z
  .object({
    name: z.string().min(1),
    x: z.array(z.number().nullable()).min(1),
    y: z.array(YValueSchema).min(1),
    pointLabels: z.array(z.string().nullable()).optional(),
    unit: z.string().nullable().optional(),
    labelledIndices: LabelledIndicesSchema,
  })
  .strict()
  .refine((s) => s.x.length === s.y.length, XY_LENGTH_ERROR)

const DualAxisSeriesSchema = z
  .object({
    name: z.string().min(1),
    axis: z.enum(["left", "right"]),
    mark: z.enum(["line", "bar"]).optional(),
    x: z.array(XValueSchema).min(1),
    y: z.array(YValueSchema).min(1),
    unit: z.string().nullable().optional(),
    labelledIndices: LabelledIndicesSchema,
  })
  .strict()
  .refine((s) => s.x.length === s.y.length, XY_LENGTH_ERROR)

const ComboSeriesSchema = z
  .object({
    name: z.string().min(1),
    mark: z.enum(["bar", "line", "area"]),
    axis: z.enum(["left", "right"]).optional(),
    x: z.array(XValueSchema).min(1),
    y: z.array(YValueSchema).min(1),
    unit: z.string().nullable().optional(),
    labelledIndices: LabelledIndicesSchema,
  })
  .strict()
  .refine((s) => s.x.length === s.y.length, XY_LENGTH_ERROR)

const PieSliceSchema = z
  .object({
    label: z.string().min(1),
    value: YValueSchema,
    labelled: z.boolean().optional(),
  })
  .strict()

export const LineChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxis: AxisSpecSchema,
    series: z.array(XYSeriesSchema).min(1),
  })
  .strict()

export const BarChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxis: AxisSpecSchema,
    orientation: z.enum(["vertical", "horizontal"]).optional(),
    series: z.array(XYSeriesSchema).min(1),
  })
  .strict()

export const StackedBarChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxis: AxisSpecSchema,
    orientation: z.enum(["vertical", "horizontal"]).optional(),
    series: z.array(XYSeriesSchema).min(1),
  })
  .strict()

export const AreaChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxis: AxisSpecSchema,
    stacked: z.boolean().optional(),
    series: z.array(XYSeriesSchema).min(1),
  })
  .strict()

export const ScatterChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxis: AxisSpecSchema,
    series: z.array(ScatterSeriesSchema).min(1),
  })
  .strict()

export const PieChartInputSchema = z
  .object({
    title: z.string().min(1),
    unit: z.string().nullable().optional(),
    slices: z.array(PieSliceSchema).min(1),
  })
  .strict()

export const DualAxisChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxisLeft: AxisSpecSchema,
    yAxisRight: AxisSpecSchema,
    series: z.array(DualAxisSeriesSchema).min(1),
  })
  .strict()

export const ComboChartInputSchema = z
  .object({
    title: z.string().min(1),
    xAxis: AxisSpecSchema,
    yAxisLeft: AxisSpecSchema,
    yAxisRight: AxisSpecSchema.optional(),
    series: z.array(ComboSeriesSchema).min(1),
  })
  .strict()

export const CHART_INPUT_SCHEMAS = {
  line: LineChartInputSchema,
  bar: BarChartInputSchema,
  stacked_bar: StackedBarChartInputSchema,
  area: AreaChartInputSchema,
  scatter: ScatterChartInputSchema,
  pie: PieChartInputSchema,
  dual_axis: DualAxisChartInputSchema,
  combo: ComboChartInputSchema,
} as const

export type ChartInputMap = {
  readonly [S in ChartShape]: z.infer<(typeof CHART_INPUT_SCHEMAS)[S]>
}

export type ChartInput<S extends ChartShape = ChartShape> = ChartInputMap[S]

export function parseChartInput<S extends ChartShape>(shape: S, payload: unknown): ChartInputMap[S] {
  return CHART_INPUT_SCHEMAS[shape].parse(payload) as ChartInputMap[S]
}

export function chartInputJsonSchemas(): Readonly<Record<ChartShape, Record<string, unknown>>> {
  return {
    line: z.toJSONSchema(LineChartInputSchema),
    bar: z.toJSONSchema(BarChartInputSchema),
    stacked_bar: z.toJSONSchema(StackedBarChartInputSchema),
    area: z.toJSONSchema(AreaChartInputSchema),
    scatter: z.toJSONSchema(ScatterChartInputSchema),
    pie: z.toJSONSchema(PieChartInputSchema),
    dual_axis: z.toJSONSchema(DualAxisChartInputSchema),
    combo: z.toJSONSchema(ComboChartInputSchema),
  }
}
