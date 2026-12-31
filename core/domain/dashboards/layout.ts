import { z } from "zod"

export const presetSchema = z.enum(["grid-2", "grid-3", "story", "kpi-top", "compare-2"])
export function placement(preset: z.infer<typeof presetSchema>, index: number) {
  if (preset === "kpi-top" && index === 0) return { x: 0, y: 0, w: 12, h: 2 }
  const cols = { story: 1, "grid-3": 3, "grid-2": 2, "compare-2": 2, "kpi-top": 2 }[preset]
  const offset = preset === "kpi-top" ? index - 1 : index
  return { x: (offset % cols) * (12 / cols), y: 3 * Math.floor(offset / cols) + (preset === "kpi-top" ? 2 : 0), w: 12 / cols, h: 3 }
}

export const gridPosition = {
  x: z.number().int().min(0).max(11).default(0),
  y: z.number().int().nonnegative().default(0),
  w: z.number().int().min(1).max(12).default(6),
  h: z.number().int().positive().default(3),
}
