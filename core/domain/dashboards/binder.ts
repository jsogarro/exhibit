import { widgetSchema, type Widget } from "./definition.schema"

export interface BindingEvidence {
  itemId: string
  kind: "chart" | "table"
  entitled: boolean
  series: readonly string[]
}

export function bindWidget(raw: unknown, evidence: readonly BindingEvidence[]): Widget | null {
  const result = widgetSchema.safeParse(raw)
  if (!result.success) return null
  const widget = result.data
  const ref = evidence.find(e => e.itemId === widget.itemId && e.kind === widget.kind)
  if (!ref?.entitled) return null
  if (widget.input.seriesRefs?.some(name => !ref.series.includes(name))) return null
  return widget
}
