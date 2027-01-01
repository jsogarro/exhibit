import { z } from "zod"

import { FRAMING_TEMPLATE_IDS } from "./framing"

const Label = z.string().min(1).max(200)
const SentenceId = z.string().min(1).max(64)
const Num = z.number().refine(Number.isFinite, "must be finite")

export const RefSchema = z.object({
  documentVersionId: z.string().min(1),
  itemVersionId: z.string().min(1),
  cellId: z.string().min(1).optional(),
  observationId: z.string().min(1).optional(),
}).strict()
export type Ref = z.infer<typeof RefSchema>

export const SCALES = { one: 1, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 } as const

export const UnitSchema = z.object({
  kind: z.enum(["number", "currency", "percent", "bp"]),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  scale: z.enum(["one", "thousand", "million", "billion", "trillion"]),
}).strict()
export type Unit = z.infer<typeof UnitSchema>

export const NumericClaimSchema = z.object({
  kind: z.literal("numeric"), sentenceId: SentenceId,
  entity: Label, metric: Label, period: Label, unit: UnitSchema,
  value: Num, hedged: z.boolean(), ref: RefSchema,
}).strict()
export type NumericClaim = z.infer<typeof NumericClaimSchema>

export const DERIVED_OPS = ["diff", "pct_change", "ratio", "sum", "mean", "max", "min"] as const
export const DerivedClaimSchema = z.object({
  kind: z.literal("derived"), sentenceId: SentenceId,
  op: z.enum(DERIVED_OPS), inputs: z.array(RefSchema).min(2).max(12),
  value: Num, unit: UnitSchema, hedged: z.boolean(),
}).strict()
export type DerivedClaim = z.infer<typeof DerivedClaimSchema>

export const RELATIONS = ["above", "below", "rose", "fell", "unchanged", "largest", "smallest"] as const
export const QualitativeClaimSchema = z.object({
  kind: z.literal("qualitative"), sentenceId: SentenceId,
  relation: z.enum(RELATIONS), subject: RefSchema, object: z.array(RefSchema).min(1).max(12),
}).strict()
export type QualitativeClaim = z.infer<typeof QualitativeClaimSchema>

export const CoverageClaimSchema = z.object({
  kind: z.literal("coverage"), sentenceId: SentenceId,
  requested: z.array(Label).max(50), found: z.array(Label).max(50), missing: z.array(Label).max(50),
  inaccessible: z.number().int().nonnegative(),
}).strict()
export type CoverageClaim = z.infer<typeof CoverageClaimSchema>

// Framing is a template id from the closed set; code fills its slots, so no wording or number comes from the model.
export const FramingSentenceSchema = z.object({
  kind: z.literal("framing"), sentenceId: SentenceId, templateId: z.enum(FRAMING_TEMPLATE_IDS),
}).strict()
export type FramingSentence = z.infer<typeof FramingSentenceSchema>

export const PageSpanRefSchema = z
  .object({
    spanId: z.string().min(1).max(64),
    documentVersionId: z.string().min(1),
    pageNo: z.number().int().min(1),
    textSha256: z.string().regex(/^[a-f0-9]{64}$/),
    normStart: z.number().int().nonnegative(),
    normEnd: z.number().int().positive(),
  })
  .strict()
  .refine((r) => r.normEnd > r.normStart, "normEnd must exceed normStart")
export type PageSpanRef = z.infer<typeof PageSpanRefSchema>

export const QuoteClaimSchema = z
  .object({
    kind: z.literal("quote"),
    sentenceId: SentenceId,
    quote: z.string().min(1).max(600),
    spanRef: PageSpanRefSchema,
    period: Label.optional(),
    unit: UnitSchema.optional(),
    claimedValue: Num.optional(),
  })
  .strict()
export type QuoteClaim = z.infer<typeof QuoteClaimSchema>

export const ExhibitKindSchema = z.enum(["chart", "table"])
export const RequestedExhibitSchema = z
  .object({
    itemVersionId: z.string().min(1),
    documentVersionId: z.string().min(1),
    kind: ExhibitKindSchema.optional(),
  })
  .strict()
export type RequestedExhibit = z.infer<typeof RequestedExhibitSchema>

export const DraftSentenceSchema = z.discriminatedUnion("kind", [
  NumericClaimSchema, DerivedClaimSchema, QualitativeClaimSchema, CoverageClaimSchema, FramingSentenceSchema,
])
export type DraftSentence = z.infer<typeof DraftSentenceSchema>

export const AnswerDraftSchema = z.object({ sentences: z.array(DraftSentenceSchema).max(40) }).strict()
export type AnswerDraft = z.infer<typeof AnswerDraftSchema>

export const ChatDraftSentenceSchema = z.discriminatedUnion("kind", [
  NumericClaimSchema,
  DerivedClaimSchema,
  QualitativeClaimSchema,
  CoverageClaimSchema,
  FramingSentenceSchema,
  QuoteClaimSchema,
])
export type ChatDraftSentence = z.infer<typeof ChatDraftSentenceSchema>

export const ChatAnswerDraftSchema = z
  .object({
    sentences: z.array(ChatDraftSentenceSchema).max(40),
    exhibits: z.array(RequestedExhibitSchema).max(16).optional(),
    requestedExhibitTypes: z.array(ExhibitKindSchema).max(4).optional(),
  })
  .strict()
export type ChatAnswerDraft = z.infer<typeof ChatAnswerDraftSchema>

export function answerDraftJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(AnswerDraftSchema)
}
