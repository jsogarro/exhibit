import { z } from "zod"
import { prefixedIdSchema } from "../../domain/canonical/page.schema"

const askId = prefixedIdSchema("ask")
export const speechSubjectSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("answer"), id: askId }),
  z.strictObject({ type: z.literal("sentences"), id: askId, ids: z.array(z.string().min(1)).nonempty() }),
  z.strictObject({ type: z.literal("itemSummary"), id: prefixedIdSchema("itm") }),
  z.strictObject({ type: z.literal("report"), id: prefixedIdSchema("rpt") }),
])
export type SpeechSubject = z.infer<typeof speechSubjectSchema>
