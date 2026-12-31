import { z } from "zod"
import { gridPosition } from "./layout"

const refName = z.string().min(1).max(120).regex(/^[^<>:/\\]+$/u)
const helperInput = z.strictObject({ seriesRefs: z.array(refName).min(1).max(32).optional() })
export const widgetSchema = z.strictObject({
  id: z.string().regex(/^[\w-]{1,80}$/u),
  kind: z.enum(["chart", "table"]),
  itemId: z.string().regex(/^itm_[0-9A-HJKMNP-TV-Z]{26}$/u),
  input: helperInput.default({}),
  display: z.enum(["redraw","crop"]).default("redraw"),
  ...gridPosition,
}).refine(w => w.x + w.w <= 12, "Tile exceeds the grid width")

export const definitionSchema = z.strictObject({
  widgets: z.array(widgetSchema).max(12),
  coverageNote: z.string().max(160).optional(),
}).refine(d => new Set(d.widgets.map(w => w.id)).size === d.widgets.length, "Duplicate widget id")

export type Widget = z.output<typeof widgetSchema>
export type Definition = z.output<typeof definitionSchema>
