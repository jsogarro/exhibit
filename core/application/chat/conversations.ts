import type { AppConfig } from "../../config/schema"
import type { Clock } from "../../domain/clock"
import type { Hasher, Id, IdGen } from "../../domain/ids"
import { InvalidCursorError } from "../../domain/search/cursor"
import { buildPinnedScopeAuth } from "../ask/release-recheck"
import type { AskJob, AskStorage } from "../ask/store"
import type { SqlWriterLike } from "../deletion/types"
import { decodeJobCursor, encodeJobCursor } from "../local/jobs"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { Gateway } from "../ports/gateway"
import type { ChatService } from "./capability"
import {
  buildConversationSummary,
  deleteConversationInDb,
  stopConversationInDb,
  type RawConversationRow,
} from "./conversation-ops"
import { resolveNewConversationSources, type SourceSelectionInput } from "./editions"
import { repairStrandedChatState, type StrandedRepairReport } from "./recovery"
import { appendConversationTurn, type AppendTurnInput } from "./turn-admission"
import {
  appendConversationAudit,
  projectTurnRow,
  requireConversationOwner,
  type ConversationDetailView,
  type ConversationSummaryView,
  type ConversationTurnView,
  type RawTurnRow,
  type StopConversationResult,
} from "./turn-types"

export interface ConversationServiceDeps {
  readonly config: AppConfig
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
  readonly hasher: Hasher
  readonly gateway: Gateway
  readonly chat: ChatService
  readonly saveReplay: AskStorage["saveReplay"]
}

export interface AppendTurnRequest {
  readonly conversationId: string
  readonly input: AppendTurnInput
  readonly requestId: string
  readonly source: AskJob["source"]
}

export interface ConversationService {
  readonly create: (
    principal: Principal,
    input: { readonly title?: string; readonly sources: readonly SourceSelectionInput[] },
    requestId: string,
  ) => Promise<ConversationSummaryView>
  readonly list: (
    principal: Principal,
    query: { readonly limit?: number; readonly cursor?: string },
  ) => { readonly data: readonly ConversationSummaryView[]; readonly page: { readonly hasMore: boolean; readonly nextCursor: string | null } }
  readonly get: (
    principal: Principal,
    id: string,
    query: { readonly limit?: number; readonly cursor?: string },
  ) => ConversationDetailView | null
  readonly appendTurn: (principal: Principal, req: AppendTurnRequest) => Promise<ConversationTurnView>
  readonly stop: (principal: Principal, id: string, requestId: string) => Promise<StopConversationResult>
  readonly remove: (principal: Principal, id: string, requestId: string) => Promise<{ readonly id: Id<"cnv"> }>
  readonly repairStranded: () => Promise<StrandedRepairReport>
}

function decodeTurnSeqCursor(cursor: string): number {
  if (!/^\d+$/.test(cursor)) throw new InvalidCursorError()
  const seq = Number(cursor)
  if (!Number.isSafeInteger(seq) || seq < 1) throw new InvalidCursorError()
  return seq
}

function createConversationOp(
  deps: ConversationServiceDeps,
  principal: Principal,
  params: { readonly input: { readonly title?: string; readonly sources: readonly SourceSelectionInput[] }; readonly requestId: string },
): Promise<ConversationSummaryView> {
  const { workspaceId, userId } = requireConversationOwner(principal)
  const { input, requestId } = params
  return deps.writer.write(async (db) => {
    const nowIso = deps.clock.now().toISOString()
    const { sources, scopeFingerprint } = resolveNewConversationSources(db, { workspaceId, inputs: input.sources, hasher: deps.hasher })
    const id = deps.idGen.next("cnv")
    db.prepare(
      `insert into conversation (workspace_id, id, owner_id, title, scope_fingerprint, source_count, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspaceId, id, userId, input.title ?? null, scopeFingerprint, sources.length, nowIso, nowIso)
    const insSrc = db.prepare(
      `insert into conversation_source (
         workspace_id, conversation_id, document_id, document_version_id, version_no,
         pdf_digest, manifest_digest, content_revision, pinned_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const s of sources) {
      insSrc.run(workspaceId, id, s.documentId, s.documentVersionId, s.versionNo, s.pdfDigest, s.manifestDigest, s.contentRevision, nowIso)
    }
    appendConversationAudit(db, {
      idGen: deps.idGen, principal, requestId, action: "conversation.create", targetId: id, nowIso, details: { conversationId: id },
    })
    const row = db
      .prepare("select id, title, scope_fingerprint, source_count, created_at, updated_at from conversation where workspace_id = ? and id = ?")
      .get(workspaceId, id) as RawConversationRow
    const body = buildConversationSummary(db, { workspaceId, row, hasher: deps.hasher })
    await deps.saveReplay(db, toWorkspaceScope(principal, requestId), { status: 201, body })
    return body
  })
}

function listConversationsOp(
  deps: ConversationServiceDeps,
  principal: Principal,
  query: { readonly limit?: number; readonly cursor?: string },
) {
  const { workspaceId, userId } = requireConversationOwner(principal)
  const limit = Math.min(100, Math.max(1, query.limit ?? 24))
  const before = query.cursor ? decodeJobCursor(query.cursor) : null
  if (query.cursor && !before) throw new InvalidCursorError()
  return deps.writer.readOnly((db) => {
    const rows = db
      .prepare(
        `select id, title, scope_fingerprint, source_count, created_at, updated_at
         from conversation where workspace_id = ? and owner_id = ?
         ${before ? "and (updated_at, id) < (?, ?)" : ""}
         order by updated_at desc, id desc limit ?`,
      )
      .all(workspaceId, userId, ...(before ? [before.createdAt, before.id] : []), limit + 1) as RawConversationRow[]
    const data = rows.slice(0, limit).map((row) => buildConversationSummary(db, { workspaceId, row, hasher: deps.hasher }))
    const last = data.at(-1)
    const hasMore = rows.length > limit
    return { data, page: { hasMore, nextCursor: hasMore && last ? encodeJobCursor(last.updatedAt, last.id) : null } }
  })
}

function getConversationOp(
  deps: ConversationServiceDeps,
  principal: Principal,
  params: { readonly id: string; readonly query: { readonly limit?: number; readonly cursor?: string } },
): ConversationDetailView | null {
  const { workspaceId, userId } = requireConversationOwner(principal)
  const { id, query } = params
  const limit = Math.min(100, Math.max(1, query.limit ?? 50))
  const afterSeq = query.cursor ? decodeTurnSeqCursor(query.cursor) : 0
  return deps.writer.readOnly((db) => {
    const conv = db
      .prepare("select id, title, scope_fingerprint, source_count, created_at, updated_at from conversation where workspace_id = ? and id = ? and owner_id = ?")
      .get(workspaceId, id, userId) as RawConversationRow | undefined
    if (!conv) return null
    const summary = buildConversationSummary(db, { workspaceId, row: conv, hasher: deps.hasher })
    const turnRows = db
      .prepare(
        `select ct.*, a.released_json, a.coverage_json from conversation_turn ct
         join ask a on a.workspace_id = ct.workspace_id and a.id = ct.ask_id
         where ct.workspace_id = ? and ct.conversation_id = ? and ct.seq > ?
         order by ct.seq asc limit ?`,
      )
      .all(workspaceId, id, afterSeq, limit + 1) as RawTurnRow[]
    const pinnedScope = buildPinnedScopeAuth(summary)
    const turns = turnRows.slice(0, limit).map((r) => projectTurnRow(db, { workspaceId, row: r, pinnedScope }))
    const hasMore = turnRows.length > limit
    const last = turns.at(-1)
    return { ...summary, turns, turnsPage: { hasMore, nextCursor: hasMore && last ? String(last.seq) : null } }
  })
}

export function createConversationService(deps: ConversationServiceDeps): ConversationService {
  return {
    create: (principal, input, requestId) => createConversationOp(deps, principal, { input, requestId }),
    list: (principal, query) => listConversationsOp(deps, principal, query),
    get: (principal, id, query) => getConversationOp(deps, principal, { id, query }),
    appendTurn: (principal, req) => appendConversationTurn(deps, { principal, ...req }),
    stop(principal, id, requestId) {
      const { workspaceId, userId } = requireConversationOwner(principal)
      return deps.writer.write(async (db) => {
        const nowIso = deps.clock.now().toISOString()
        const body = stopConversationInDb(db, { workspaceId, userId, conversationId: id, nowIso })
        appendConversationAudit(db, {
          idGen: deps.idGen, principal, requestId, action: "conversation.stop", targetId: id, nowIso,
          details: { conversationId: id, ...(body.turnId ? { turnId: body.turnId } : {}) },
        })
        await deps.saveReplay(db, toWorkspaceScope(principal, requestId), { status: 200, body })
        return body
      })
    },
    remove(principal, id, requestId) {
      const { workspaceId, userId } = requireConversationOwner(principal)
      return deps.writer.write(async (db) => {
        const nowIso = deps.clock.now().toISOString()
        deleteConversationInDb(db, { workspaceId, userId, conversationId: id, nowIso })
        const body = { id: id as Id<"cnv"> }
        appendConversationAudit(db, {
          idGen: deps.idGen, principal, requestId, action: "conversation.delete", targetId: id, nowIso, details: { conversationId: id },
        })
        await deps.saveReplay(db, toWorkspaceScope(principal, requestId), { status: 200, body })
        return body
      })
    },
    repairStranded: () => repairStrandedChatState(deps.writer, deps.clock),
  }
}
