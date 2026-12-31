import { CHART_INPUT_SCHEMAS, CHART_SHAPES, type ChartInputMap, type ChartShape } from "../../charts/inputs"

export type RedrawNullReason = "invalid_tool_input" | "no_helper_for_shape"

export type HelperInputResult =
  | { readonly ok: true; readonly shape: ChartShape; readonly input: ChartInputMap[ChartShape] }
  | { readonly ok: false; readonly reason: RedrawNullReason }

export type PathIOutcome =
  | { readonly ok: true; readonly shape: ChartShape; readonly input: ChartInputMap[ChartShape]; readonly attempts: number }
  | { readonly ok: false; readonly redraw: null; readonly reason: RedrawNullReason; readonly attempts: number }

export const HELPER_TOOL_NAMES: Readonly<Record<ChartShape, string>> = {
  line: "plot_line", bar: "plot_bar", stacked_bar: "plot_stacked_bar", area: "plot_area",
  scatter: "plot_scatter", pie: "plot_pie", dual_axis: "plot_dual_axis", combo: "plot_combo",
}
// The model calls this instead of a helper when the chart is a shape none covers (map, Sankey, waterfall).
export const NO_HELPER_TOOL = "no_helper_for_shape"

const TOOL_TO_SHAPE = new Map<string, ChartShape>(CHART_SHAPES.map((s) => [HELPER_TOOL_NAMES[s], s]))
const isShape = (s: string): s is ChartShape => (CHART_SHAPES as readonly string[]).includes(s)
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const looksLikePlotly = (v: unknown): boolean => isRecord(v) && "data" in v && "layout" in v

// The one validator Path I calls and Path V data pass through: the shape's zod `input`.
export function helperInput(shape: string, payload: unknown): HelperInputResult {
  if (!isShape(shape)) return { ok: false, reason: "no_helper_for_shape" }
  const parsed = CHART_INPUT_SCHEMAS[shape].safeParse(payload)
  return parsed.success ? { ok: true, shape, input: parsed.data } : { ok: false, reason: "invalid_tool_input" }
}

export function checkHelperCall(raw: unknown): HelperInputResult {
  if (looksLikePlotly(raw) || !isRecord(raw) || !Array.isArray(raw.calls) || raw.calls.length !== 1) {
    return { ok: false, reason: "invalid_tool_input" }
  }
  const call: unknown = raw.calls[0]
  if (!isRecord(call) || typeof call.name !== "string" || looksLikePlotly(call.arguments)) return { ok: false, reason: "invalid_tool_input" }
  if (call.name === NO_HELPER_TOOL) return { ok: false, reason: "no_helper_for_shape" }
  const shape = TOOL_TO_SHAPE.get(call.name)
  return shape ? helperInput(shape, call.arguments) : { ok: false, reason: "invalid_tool_input" }
}

// One retry after a rejected call; a declared no-helper shape is final.
export async function runPathI(attempt: (attemptIndex: number) => Promise<unknown>): Promise<PathIOutcome> {
  let last: HelperInputResult = { ok: false, reason: "invalid_tool_input" }
  for (let i = 0; i < 2; i += 1) {
    last = checkHelperCall(await attempt(i))
    if (last.ok) return { ...last, attempts: i + 1 }
    if (last.reason === "no_helper_for_shape") return { ok: false, redraw: null, reason: last.reason, attempts: i + 1 }
  }
  return { ok: false, redraw: null, reason: last.reason, attempts: 2 }
}
