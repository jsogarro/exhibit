import type { ReleasedAnswer, ReleasedSentence } from "../../domain/answer/release"
import {
  MAX_CONTEXT_TOKENS,
  MAX_PRIOR_EXCHANGES,
  selectBoundedExchanges,
  type BoundedConversationContext,
  type PriorExchangeInput,
} from "../../domain/chat/context"
import { extractPeriodsFromText } from "../../domain/chat/follow-up"
import type { Hasher, Id } from "../../domain/ids"
import { scanForInjection } from "../../domain/security/injection-scanner"
import { isItemEntitledLiveInDb, isSpanEntitledLiveInDb } from "../ask/release-recheck"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { GatewayError } from "../ports/gateway"
import {
  extractAnchorsFromAuthorizedContent,
  filterAuthorizedClarificationCandidates,
  formatAuthorizedExhibitsSummary,
  reprojectAuthorizedExhibitsForContext,
} from "./context-auth"
import { loadValidTurnAndScopeInDb, type ConversationDispatchContext } from "./dispatch-db"

interface RawPriorTurnRow {
  readonly id: string
  readonly seq: number
  readonly state: string
  readonly question: string
  readonly released_json: string
}

export interface LoadBoundedContextParams {
  readonly workspaceId: Id<"ws">
  readonly conversationId: Id<"cnv">
  readonly currentTurnSeq: number
  readonly ownerId: Id<"usr">
  readonly allowedVersionIds: ReadonlySet<string>
  readonly pinnedRevisionsByVersionId?: ReadonlyMap<string, string>
  readonly includeSuspect?: boolean
  readonly maxExchanges?: number
  readonly maxTokens?: number
}

function isRefAuthorizedForContext(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly versionId: string; readonly itemVersionId: string; readonly allowedVersionIds: ReadonlySet<string> },
): boolean {
  if (!params.allowedVersionIds.has(params.versionId)) return false
  return isItemEntitledLiveInDb(db, {
    workspaceId: params.workspaceId,
    documentVersionId: params.versionId,
    itemVersionId: params.itemVersionId,
  })
}

function isSentenceAuthorizedForContext(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly allowedVersionIds: ReadonlySet<string>; readonly includeSuspect: boolean },
  s: ReleasedSentence,
): boolean {
  const spanRefs = s.spanRefs ?? []
  if (s.inTrash || !s.text?.trim() || (s.refs.length === 0 && spanRefs.length === 0)) return false
  const refsOk = s.refs.every((r) =>
    isRefAuthorizedForContext(db, {
      workspaceId: params.workspaceId, versionId: r.documentVersionId, itemVersionId: r.itemVersionId, allowedVersionIds: params.allowedVersionIds,
    }),
  )
  const spansOk = spanRefs.every(
    (sr) =>
      params.allowedVersionIds.has(sr.documentVersionId) &&
      isSpanEntitledLiveInDb(db, {
        workspaceId: params.workspaceId, documentVersionId: sr.documentVersionId, pageNo: sr.pageNo, textSha256: sr.textSha256,
      }),
  )
  return refsOk && spansOk && (params.includeSuspect || !scanForInjection(s.text).suspect)
}

function reprojectReleasedSentences(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly allowedVersionIds: ReadonlySet<string>
    readonly includeSuspect: boolean
    readonly sentences: readonly ReleasedSentence[]
  },
): readonly ReleasedSentence[] {
  return params.sentences.filter((s) => isSentenceAuthorizedForContext(db, params, s))
}

function buildResolvedExchange(
  db: SqlDbLike,
  params: { readonly row: RawPriorTurnRow; readonly answer: ReleasedAnswer; readonly ctx: LoadBoundedContextParams; readonly includeSuspect: boolean },
): PriorExchangeInput | null {
  const { row, answer, ctx, includeSuspect } = params
  const surviving = reprojectReleasedSentences(db, {
    workspaceId: ctx.workspaceId,
    allowedVersionIds: ctx.allowedVersionIds,
    includeSuspect,
    sentences: answer.sentences,
  })
  const exhibits = reprojectAuthorizedExhibitsForContext(db, {
    workspaceId: ctx.workspaceId,
    allowedVersionIds: ctx.allowedVersionIds,
    pinnedRevisionsByVersionId: ctx.pinnedRevisionsByVersionId,
    includeSuspect,
    exhibits: answer.exhibits ?? [],
  })
  if (surviving.length === 0 && exhibits.length === 0) return null
  const sentenceText = surviving.map((s) => s.text).filter((t): t is string => t !== null).join(" ")
  const exhibitText = exhibits.length > 0 ? formatAuthorizedExhibitsSummary(exhibits) : ""
  const answerText = [sentenceText, exhibitText].filter((s) => s.length > 0).join(" ")
  const anchors = extractAnchorsFromAuthorizedContent({ answer, sentences: surviving, exhibits })
  return {
    turnId: row.id,
    seq: row.seq,
    question: row.question,
    answerText,
    entities: anchors.entities,
    periods: anchors.periods,
  }
}

function buildPendingClarificationExchange(
  db: SqlDbLike,
  params: { readonly row: RawPriorTurnRow; readonly answer: ReleasedAnswer; readonly ctx: LoadBoundedContextParams; readonly includeSuspect: boolean },
): PriorExchangeInput | null {
  const { row, answer, ctx, includeSuspect } = params
  if (!answer.clarification) return null
  const rawCandidates = answer.clarification.candidates
  const authorizedCandidates = filterAuthorizedClarificationCandidates(db, {
    workspaceId: ctx.workspaceId,
    allowedVersionIds: ctx.allowedVersionIds,
    includeSuspect,
    candidates: rawCandidates,
  })
  if (rawCandidates.length > 0 && authorizedCandidates.length === 0) return null
  return {
    turnId: row.id,
    seq: row.seq,
    question: row.question,
    answerText: "Pending clarification requested for prior question.",
    entities: [],
    periods: extractPeriodsFromText(row.question),
    pendingClarification: {
      reason: answer.clarification.reason,
      candidates: authorizedCandidates,
    },
  }
}

function processPriorTurnRow(
  db: SqlDbLike,
  params: {
    readonly row: RawPriorTurnRow
    readonly ctx: LoadBoundedContextParams
    readonly includeSuspect: boolean
    readonly state: { checkedLatest: boolean; readonly eligible: PriorExchangeInput[] }
  },
): void {
  const { row, ctx, includeSuspect, state } = params
  const isLatest = !state.checkedLatest
  state.checkedLatest = true
  if (!includeSuspect && scanForInjection(row.question).suspect) return
  const answer = JSON.parse(row.released_json) as ReleasedAnswer
  if (row.state === "abstained") {
    if (!isLatest) return
    const pending = buildPendingClarificationExchange(db, { row, answer, ctx, includeSuspect })
    if (pending) state.eligible.push(pending)
    return
  }
  const exchange = buildResolvedExchange(db, { row, answer, ctx, includeSuspect })
  if (exchange) state.eligible.push(exchange)
}

export function loadBoundedConversationContext(
  db: SqlDbLike,
  params: LoadBoundedContextParams,
): BoundedConversationContext {
  const includeSuspect = params.includeSuspect === true
  const rows = db
    .prepare(
      `select ct.id, ct.seq, ct.state, ct.question, a.released_json
       from conversation_turn ct
       join ask a on a.workspace_id = ct.workspace_id and a.id = ct.ask_id
       where ct.workspace_id = ? and ct.conversation_id = ? and ct.owner_id = ?
         and ct.seq < ? and ct.state in ('completed', 'partial', 'abstained') and a.released_json is not null
       order by ct.seq desc`,
    )
    .all(params.workspaceId, params.conversationId, params.ownerId, params.currentTurnSeq) as RawPriorTurnRow[]

  const state: { checkedLatest: boolean; readonly eligible: PriorExchangeInput[] } = {
    checkedLatest: false,
    eligible: [],
  }
  for (const row of rows) {
    processPriorTurnRow(db, { row, ctx: params, includeSuspect, state })
  }
  return selectBoundedExchanges(state.eligible, {
    maxExchanges: params.maxExchanges ?? MAX_PRIOR_EXCHANGES,
    maxTokens: params.maxTokens ?? MAX_CONTEXT_TOKENS,
  })
}

export function loadAuthorizedTurnContext(
  writer: SqlWriterLike,
  params: {
    readonly ctx: ConversationDispatchContext
    readonly hasher: Hasher
    readonly nowIso: string
    readonly includeSuspect: boolean
  },
): BoundedConversationContext {
  return writer.readOnly((db) => {
    const checked = loadValidTurnAndScopeInDb(db, {
      ctx: params.ctx,
      hasher: params.hasher,
      allowedStates: ["queued", "running"],
      nowIso: params.nowIso,
    })
    if (!checked) {
      throw new GatewayError("canceled", "Conversation turn is no longer active, authorized, or pinned to valid editions.")
    }
    return loadBoundedConversationContext(db, {
      workspaceId: params.ctx.workspaceId,
      conversationId: params.ctx.conversationId,
      currentTurnSeq: checked.turn.seq,
      ownerId: checked.turn.owner_id as Id<"usr">,
      allowedVersionIds: checked.allowedVersionIds,
      pinnedRevisionsByVersionId: checked.pinnedRevisionsByVersionId,
      includeSuspect: params.includeSuspect,
    })
  })
}
