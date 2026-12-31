import { z } from "zod"

import { TASKS, type Task } from "./tasks"

export const SECURITY_STAGES = ["extraction", "answer", "compose", "exempt"] as const
export type SecurityStage = (typeof SECURITY_STAGES)[number]

const StagedEntrySchema = z
  .object({
    stage: z.enum(["extraction", "answer", "compose"]),
    note: z.string().optional(),
  })
  .strict()

const ExemptEntrySchema = z
  .object({
    stage: z.literal("exempt"),
    reason: z.string().min(1),
  })
  .strict()

export const StageMapEntrySchema = z.union([StagedEntrySchema, ExemptEntrySchema])
export type StageMapEntry = z.infer<typeof StageMapEntrySchema>

export type StageMap = Readonly<Record<Task, StageMapEntry>>

export function parseStageMap(raw: unknown): StageMap {
  const recordSchema = z.record(z.string(), StageMapEntrySchema)
  const parsed = recordSchema.parse(raw)
  for (const task of TASKS) {
    if (!(task in parsed)) {
      throw new Error(`Stage map missing required task "${task}"`)
    }
  }
  return parsed as StageMap
}
