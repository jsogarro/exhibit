import { z } from "zod"

import { RefSchema } from "../../core/domain/answer/draft.schema"

export const TurnStateSchema = z.enum(["queued", "running", "completed", "partial", "abstained", "failed", "canceled"])

const BoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number(),
  h: z.number(),
})

export const SpanHighlightSchema = z.object({
  status: z.enum(["mapped", "quote_only"]),
  boxes: z.array(BoxSchema),
  pageWidthPt: z.number().nullable(),
  pageHeightPt: z.number().nullable(),
  rotation: z.number().int(),
  reason: z
    .enum(["missing_word_boxes", "ambiguous_match", "no_word_match", "unsupported_rotation", "missing_dimensions"])
    .optional(),
})

const ReleasedSpanRefSchema = z.object({
  spanId: z.string(),
  documentId: z.string(),
  documentVersionId: z.string(),
  documentTitle: z.string(),
  editionPeriod: z.string().nullable(),
  pageNo: z.number().int().min(1),
  textSha256: z.string(),
  normStart: z.number().int().nonnegative(),
  normEnd: z.number().int().positive(),
  origStart: z.number().int().nonnegative().nullable(),
  origEnd: z.number().int().nonnegative().nullable(),
  quote: z.string(),
  highlight: SpanHighlightSchema.optional(),
})

export const ExhibitCardSchema = z.object({
  itemId: z.string(),
  itemVersionId: z.string(),
  documentId: z.string(),
  documentVersionId: z.string(),
  kind: z.enum(["chart", "table"]),
  title: z.string(),
  caption: z.string().nullable(),
  documentTitle: z.string(),
  publisher: z.string().nullable(),
  editionLabel: z.string().nullable(),
  editionPeriod: z.string().nullable(),
  pageNo: z.number().int().min(1),
  bbox: BoxSchema.nullable(),
  contentRevision: z.string(),
  cropSha256: z.string().nullable(),
  cropUrl: z.string(),
  copyPngUrl: z.string(),
  citationUrl: z.string(),
  sourceUrl: z.string(),
  pageUrl: z.string(),
  pdfUrl: z.string(),
  citationText: z.string(),
  actions: z.object({
    canOpenSource: z.boolean(),
    canCopyImage: z.boolean(),
    canDownloadCrop: z.boolean(),
    canOpenPdf: z.boolean(),
  }),
  inTrash: z.literal(true).optional(),
})

const ExhibitCoverageSchema = z.object({
  requestedTypes: z.array(z.enum(["chart", "table"])),
  foundTypes: z.array(z.enum(["chart", "table"])),
  missingTypes: z.array(z.enum(["chart", "table"])),
  droppedCount: z.number().int().nonnegative(),
})

const SentenceSchema = z.object({
  id: z.string(),
  text: z.string().nullable(),
  refs: z.array(RefSchema),
  spanRefs: z.array(ReleasedSpanRefSchema).optional(),
  estimated: z.boolean(),
  inTrash: z.literal(true).optional(),
})

const CoverageSchema = z.object({
  requested: z.array(z.string()),
  found: z.array(z.string()),
  missing: z.array(z.string()),
  inaccessible: z.number().int(),
  excludedSuspect: z.array(z.string()),
})

const ClarificationNeedSchema = z.object({
  reason: z.enum(["ambiguous_series", "ambiguous_entity", "ambiguous_period", "ambiguous_source"]),
  prompt: z.string(),
  candidates: z.array(z.string()),
  source: z.enum(["planner", "scope_ambiguity"]),
})

const AnswerSchema = z.object({
  askId: z.string(),
  sentences: z.array(SentenceSchema),
  state: z.enum(["answered", "partial", "abstained"]),
  withheld: z.object({
    count: z.number().int(),
    byReason: z.object({
      no_evidence: z.number().int(),
      ambiguous_binding: z.number().int(),
      mismatch: z.number().int(),
      source_deleted: z.number().int(),
      ineligible_estimate: z.number().int(),
    }),
  }),
  coverage: CoverageSchema,
  capReached: z.enum(["model_calls", "retrieval_rounds", "retries", "wall_clock", "budget"]).optional(),
  clarification: ClarificationNeedSchema.optional(),
  exhibits: z.array(ExhibitCardSchema).optional(),
  exhibitCoverage: ExhibitCoverageSchema.optional(),
})

const PinnedSourceSchema = z.object({
  documentId: z.string(),
  documentVersionId: z.string(),
  versionNo: z.number().int().positive(),
  title: z.string().nullable(),
  locator: z.string().nullable(),
  contentRevision: z.string(),
  status: z.enum(["valid", "missing", "trashed", "superseded", "changed"]),
})

export const ConversationSummarySchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  scopeStatus: z.enum(["valid", "stale"]),
  scopeFingerprint: z.string(),
  sources: z.array(PinnedSourceSchema),
  turnCount: z.number().int().nonnegative(),
  totalSettledCostMicros: z.number().int().nonnegative(),
  totalQuarantinedMicros: z.number().int().nonnegative(),
  activeTurnId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const TurnSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  seq: z.number().int().positive(),
  question: z.string(),
  state: TurnStateSchema,
  askId: z.string(),
  jobId: z.string(),
  retryOfTurnId: z.string().nullable(),
  answer: AnswerSchema.nullable(),
  coverage: CoverageSchema.nullable(),
  exhibits: z.array(ExhibitCardSchema),
  cost: z.object({
    settledMicros: z.number().int().nonnegative(),
    quarantinedMicros: z.number().int().nonnegative(),
    turnLimitMicros: z.number().int().nonnegative().nullable(),
    threadLimitMicros: z.number().int().nonnegative().nullable(),
    reconciliationState: z.enum(["none", "quarantined", "reconciled"]),
  }),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
})

export const PageInfoSchema = z.object({
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
})

export const ConversationDetailSchema = ConversationSummarySchema.extend({
  turns: z.array(TurnSchema),
  turnsPage: PageInfoSchema,
})

export const IdParamsSchema = z.object({ id: z.string().min(1) })
export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(24),
  cursor: z.string().min(1).optional(),
})
export const DetailQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
})
