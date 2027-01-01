import { z } from "zod"

export const ClarificationReasonSchema = z.enum([
  "ambiguous_series",
  "ambiguous_entity",
  "ambiguous_period",
  "ambiguous_source",
])

export const ClarificationSchema = z
  .object({
    reason: ClarificationReasonSchema,
    prompt: z.string().trim().min(1).max(400),
    candidates: z.array(z.string().trim().min(1).max(160)).min(2).max(8),
  })
  .strict()

export type PlannerClarification = z.infer<typeof ClarificationSchema>

export const PlanSchema = z
  .object({
    requested: z
      .array(
        z
          .object({
            entity: z.string().min(1).max(160),
            period: z.string().min(1).max(80),
          })
          .strict(),
      )
      .max(50),
    nextQuery: z.string().trim().min(1).max(300).nullable(),
    clarification: ClarificationSchema.nullable().optional(),
  })
  .strict()
