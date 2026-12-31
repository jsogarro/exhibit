import type { PlotlyFigure } from "./inputs"

export class PlotlyAllowlistError extends Error {
  readonly code: string
  readonly path: string

  constructor(code: string, path: string, message: string) {
    super(message)
    this.name = "PlotlyAllowlistError"
    this.code = code
    this.path = path
  }
}

const ALLOWED_TOP_KEYS = new Set(["data", "layout"])
const ALLOWED_TRACE_TYPES = new Set(["scatter", "bar", "pie"])
const ALLOWED_TRACE_KEYS = new Set([
  "type", "x", "y", "labels", "values", "name", "mode", "line",
  "marker", "fill", "orientation", "text", "hovertemplate", "yaxis", "stackgroup", "customdata",
])
const ALLOWED_LAYOUT_KEYS = new Set([
  "title", "xaxis", "yaxis", "yaxis2", "legend", "margin",
  "barmode", "showlegend", "hovermode", "width", "height",
])
const ALLOWED_AXIS_KEYS = new Set(["title", "type", "overlaying", "side", "automargin"])
const ALLOWED_TITLE_KEYS = new Set(["text"])
const ALLOWED_MARGIN_KEYS = new Set(["t", "r", "b", "l"])
const ALLOWED_LEGEND_KEYS = new Set(["orientation", "x", "y"])
const ALLOWED_LINE_KEYS = new Set(["color", "width", "dash"])
const ALLOWED_MARKER_KEYS = new Set(["color", "colors", "size", "symbol", "line"])
const ALLOWED_MARKER_LINE_KEYS = new Set(["color", "width"])

const FORBIDDEN_KEY_RE = /^(?:source|href|url|src|images|shapes|updatemenus|config|transforms|frames|meta)$|(?:url|href)$/i
const URL_VALUE_RE = /(?:https?:\/\/|javascript:|data:|vbscript:)/i

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === "object" && !Array.isArray(val)
}

function assertCleanString(value: string, fieldPath: string): void {
  if (value.includes("<") || value.includes(">")) {
    throw new PlotlyAllowlistError("forbidden_html", fieldPath, `HTML markup is disallowed at ${fieldPath}`)
  }
  if (URL_VALUE_RE.test(value)) {
    throw new PlotlyAllowlistError("forbidden_url", fieldPath, `URL value is disallowed at ${fieldPath}`)
  }
}

function scanRecursiveSafety(value: unknown, currentPath: string): void {
  if (typeof value === "string") {
    assertCleanString(value, currentPath)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanRecursiveSafety(value[i], `${currentPath}[${String(i)}]`)
    }
    return
  }
  if (isPlainRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${currentPath}.${key}`
      if (FORBIDDEN_KEY_RE.test(key)) {
        throw new PlotlyAllowlistError("forbidden_key", childPath, `Forbidden key "${key}" at ${childPath}`)
      }
      scanRecursiveSafety(child, childPath)
    }
  }
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  objPath: string,
): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEY_RE.test(key)) {
      throw new PlotlyAllowlistError("forbidden_key", `${objPath}.${key}`, `Forbidden key "${key}" at ${objPath}.${key}`)
    }
    if (!allowed.has(key)) {
      throw new PlotlyAllowlistError("disallowed_key", `${objPath}.${key}`, `Key "${key}" is not allowed at ${objPath}`)
    }
  }
}

function validateOptionalObject(
  value: unknown,
  allowed: ReadonlySet<string>,
  fieldPath: string,
): Record<string, unknown> | null {
  if (value === undefined) return null
  if (!isPlainRecord(value)) {
    throw new PlotlyAllowlistError("invalid_object", fieldPath, `${fieldPath} must be an object`)
  }
  assertAllowedKeys(value, allowed, fieldPath)
  return value
}

function validateTrace(trace: unknown, index: number): void {
  const basePath = `data[${String(index)}]`
  if (!isPlainRecord(trace)) {
    throw new PlotlyAllowlistError("invalid_trace", basePath, `${basePath} must be an object`)
  }
  assertAllowedKeys(trace, ALLOWED_TRACE_KEYS, basePath)
  if (typeof trace.type !== "string" || !ALLOWED_TRACE_TYPES.has(trace.type)) {
    throw new PlotlyAllowlistError("disallowed_trace_type", `${basePath}.type`, `Unsupported trace type at ${basePath}.type`)
  }
  validateOptionalObject(trace.line, ALLOWED_LINE_KEYS, `${basePath}.line`)
  const marker = validateOptionalObject(trace.marker, ALLOWED_MARKER_KEYS, `${basePath}.marker`)
  if (marker) {
    validateOptionalObject(marker.line, ALLOWED_MARKER_LINE_KEYS, `${basePath}.marker.line`)
  }
  scanRecursiveSafety(trace, basePath)
}

function validateAxis(axis: unknown, axisPath: string): void {
  const rec = validateOptionalObject(axis, ALLOWED_AXIS_KEYS, axisPath)
  if (rec) {
    validateOptionalObject(rec.title, ALLOWED_TITLE_KEYS, `${axisPath}.title`)
  }
}

function assertNoForbiddenLayoutKeys(layout: Record<string, unknown>): void {
  if ("shapes" in layout) {
    throw new PlotlyAllowlistError("forbidden_layout_shapes", "layout.shapes", "layout.shapes is forbidden")
  }
  if ("updatemenus" in layout) {
    throw new PlotlyAllowlistError("forbidden_layout_updatemenus", "layout.updatemenus", "layout.updatemenus is forbidden")
  }
}

function validateLayout(layout: unknown): void {
  if (!isPlainRecord(layout)) {
    throw new PlotlyAllowlistError("invalid_layout", "layout", "layout must be an object")
  }
  if ("images" in layout) {
    throw new PlotlyAllowlistError("forbidden_layout_images", "layout.images", "layout.images is forbidden")
  }
  assertNoForbiddenLayoutKeys(layout)
  assertAllowedKeys(layout, ALLOWED_LAYOUT_KEYS, "layout")
  validateOptionalObject(layout.title, ALLOWED_TITLE_KEYS, "layout.title")
  for (const axisKey of ["xaxis", "yaxis", "yaxis2"] as const) {
    validateAxis(layout[axisKey], `layout.${axisKey}`)
  }
  validateOptionalObject(layout.margin, ALLOWED_MARGIN_KEYS, "layout.margin")
  validateOptionalObject(layout.legend, ALLOWED_LEGEND_KEYS, "layout.legend")
  scanRecursiveSafety(layout, "layout")
}

export function validatePlotlyFigure(figure: unknown): PlotlyFigure {
  if (!isPlainRecord(figure)) {
    throw new PlotlyAllowlistError("invalid_figure", "$", "Plotly figure must be an object")
  }
  assertAllowedKeys(figure, ALLOWED_TOP_KEYS, "$")
  if (!Array.isArray(figure.data) || figure.data.length === 0) {
    throw new PlotlyAllowlistError("invalid_data", "data", "Plotly figure data must be a non-empty array")
  }
  for (let i = 0; i < figure.data.length; i += 1) {
    validateTrace(figure.data[i], i)
  }
  validateLayout(figure.layout)
  return figure as unknown as PlotlyFigure
}
