import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { VersionState } from "../../domain/publish/state-machine"
import { type Principal, toWorkspaceScope } from "../local/principal"
import {
  computeDocumentEtag,
  type DocumentSummaryView,
  enrichDocumentRow,
  type RawDocRow,
} from "./documents-query"
import type { SqlDbLike, SqlWriterLike } from "./types"

export {
  computeDocumentEtag,
  type DocumentEstimateView,
  type DocumentSummaryView,
} from "./documents-query"

export interface DocumentVersionSummaryView {
  readonly id: Id<"dv">
  readonly documentId: Id<"doc">
  readonly versionNo: number
  readonly state: VersionState
  readonly pageCount: number | null
  readonly sizeBytes: number
  readonly createdAt: string
  readonly publishedAt: string | null
}

export interface PatchDocumentInput {
  readonly title?: string
  readonly locator?: string
  readonly publisherId?: Id<"pub"> | null
  readonly seriesId?: Id<"pser"> | null
  readonly editionId?: Id<"edn"> | null
}

export type PatchDocumentOutcome =
  | { readonly status: "not_found" }
  | { readonly status: "precondition_required" }
  | { readonly status: "precondition_failed" }
  | { readonly status: "updated"; readonly document: DocumentSummaryView }

export interface DocumentsService {
  listDocuments(
    principal: Principal,
    options?: { readonly limit?: number; readonly cursor?: string },
  ): Promise<{ readonly data: readonly DocumentSummaryView[]; readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean } }>
  getDocument(principal: Principal, documentId: Id<"doc">): Promise<DocumentSummaryView | null>
  listVersions(principal: Principal, documentId: Id<"doc">): Promise<readonly DocumentVersionSummaryView[] | null>
  updateDocument(
    principal: Principal,
    documentId: Id<"doc">,
    patch: PatchDocumentInput,
    options: { readonly ifMatch: string | null; readonly requestId: string },
  ): Promise<PatchDocumentOutcome>
  listLibrary(
    principal: Principal,
    options?: { readonly trash?: boolean },
  ): Promise<{ readonly data: readonly DocumentSummaryView[] }>
}

interface DocumentsServiceDeps {
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
  readonly trashDays: number
}

const DOC_SELECT = `
  select d.id, d.source_id, d.locator, d.title, d.publisher_id, d.series_id, d.edition_id,
         d.published_version_id, d.created_at, d.deleted_at,
         pub.name as publisher_name, ps.name as series_name,
         e.label as edition_label, coalesce(e.period_date, e.published_date) as edition_period,
         (select count(*) from item_version iv
          where iv.workspace_id = d.workspace_id
            and iv.document_version_id = d.published_version_id
            and iv.status = 'live') as item_count
  from document d
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
  left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id`

function actorIdFromScope(actor: ReturnType<typeof toWorkspaceScope>["actor"]): string {
  if (actor.kind === "user") return actor.userId
  if (actor.kind === "api_key") return actor.keyId
  return actor.component
}

function listDocumentsInDb(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly limit: number
  readonly cursor?: string
  readonly trashDays: number
}): { readonly data: readonly DocumentSummaryView[]; readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean } } {
  const { db, workspaceId, limit, cursor, trashDays } = params
  const rows = (
    cursor
      ? db
          .prepare(`${DOC_SELECT} where d.workspace_id = ? and d.deleted_at is null and d.id > ? order by d.id asc limit ?`)
          .all(workspaceId, cursor, limit + 1)
      : db
          .prepare(`${DOC_SELECT} where d.workspace_id = ? and d.deleted_at is null order by d.id asc limit ?`)
          .all(workspaceId, limit + 1)
  ) as RawDocRow[]
  const hasMore = rows.length > limit
  const slice = hasMore ? rows.slice(0, limit) : rows
  return {
    data: slice.map((row) => enrichDocumentRow({ db, workspaceId, row, trashDays })),
    page: { nextCursor: hasMore && slice.length > 0 ? slice[slice.length - 1].id : null, hasMore },
  }
}

function listVersionsInDb(
  db: SqlDbLike,
  workspaceId: Id<"ws">,
  documentId: Id<"doc">,
): readonly DocumentVersionSummaryView[] | null {
  const doc = db
    .prepare("select id from document where workspace_id = ? and id = ? and deleted_at is null")
    .get(workspaceId, documentId)
  if (!doc) return null
  const rows = db
    .prepare(
      `select id, document_id, version_no, state, page_count, size_bytes, created_at, published_at
       from document_version where workspace_id = ? and document_id = ?
       order by version_no desc`,
    )
    .all(workspaceId, documentId) as {
    readonly id: Id<"dv">
    readonly document_id: Id<"doc">
    readonly version_no: number
    readonly state: VersionState
    readonly page_count: number | null
    readonly size_bytes: number
    readonly created_at: string
    readonly published_at: string | null
  }[]
  return rows.map((r) => ({
    id: r.id,
    documentId: r.document_id,
    versionNo: r.version_no,
    state: r.state,
    pageCount: r.page_count,
    sizeBytes: r.size_bytes,
    createdAt: r.created_at,
    publishedAt: r.published_at,
  }))
}

function recordDocUpdateAuditInDb(params: {
  readonly db: SqlDbLike
  readonly idGen: IdGen
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly documentId: Id<"doc">
  readonly nowIso: string
}): void {
  const nextSeq = (
    params.db
      .prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?")
      .get(params.scope.workspaceId) as { s: number }
  ).s
  params.db
    .prepare(
      `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
       values (?, ?, ?, ?, ?, ?, 'document.update', 'document', ?, 'ok', ?, ?)`,
    )
    .run(
      params.scope.workspaceId, nextSeq, params.idGen.next("aud"), params.nowIso,
      params.scope.actor.kind, actorIdFromScope(params.scope.actor),
      params.documentId, params.scope.requestId, JSON.stringify({ documentId: params.documentId }),
    )
}

function applyDocumentUpdateInTx(params: {
  readonly db: SqlDbLike
  readonly deps: DocumentsServiceDeps
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly documentId: Id<"doc">
  readonly patch: PatchDocumentInput
  readonly ifMatch: string
  readonly nowIso: string
}): PatchDocumentOutcome {
  const { db, deps, scope, documentId, patch, ifMatch, nowIso } = params
  const existing = db
    .prepare(`${DOC_SELECT} where d.workspace_id = ? and d.id = ? and d.deleted_at is null`)
    .get(scope.workspaceId, documentId) as RawDocRow | undefined
  if (!existing) return { status: "not_found" }
  if (ifMatch !== "*" && ifMatch !== computeDocumentEtag(existing)) return { status: "precondition_failed" }

  db.prepare(
    `update document set title = ?, locator = ?, publisher_id = ?, series_id = ?, edition_id = ?, metadata_source = 'user'
     where workspace_id = ? and id = ?`,
  ).run(
    patch.title ?? existing.title,
    patch.locator ?? existing.locator,
    patch.publisherId === undefined ? existing.publisher_id : patch.publisherId,
    patch.seriesId === undefined ? existing.series_id : patch.seriesId,
    patch.editionId === undefined ? existing.edition_id : patch.editionId,
    scope.workspaceId,
    documentId,
  )
  recordDocUpdateAuditInDb({ db, idGen: deps.idGen, scope, documentId, nowIso })
  const updated = db
    .prepare(`${DOC_SELECT} where d.workspace_id = ? and d.id = ?`)
    .get(scope.workspaceId, documentId) as RawDocRow
  return { status: "updated", document: enrichDocumentRow({ db, workspaceId: scope.workspaceId, row: updated, trashDays: deps.trashDays }) }
}

function listLibraryInDb(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly trash: boolean
  readonly trashDays: number
}): readonly DocumentSummaryView[] {
  const { db, workspaceId, trash, trashDays } = params
  const sql = trash
    ? `${DOC_SELECT} where d.workspace_id = ? and d.deleted_at is not null order by d.deleted_at desc, d.id asc`
    : `${DOC_SELECT} where d.workspace_id = ? and d.deleted_at is null order by d.created_at desc, d.id asc`
  return (db.prepare(sql).all(workspaceId) as RawDocRow[]).map((row) =>
    enrichDocumentRow({ db, workspaceId, row, trashDays }),
  )
}

export function createDocumentsService(deps: DocumentsServiceDeps): DocumentsService {
  return {
    listDocuments: (principal, options) => {
      const scope = toWorkspaceScope(principal, "list-documents")
      const limit = Math.min(100, Math.max(1, options?.limit ?? 24))
      return Promise.resolve(
        deps.writer.readOnly((db) =>
          listDocumentsInDb({ db, workspaceId: scope.workspaceId, limit, cursor: options?.cursor, trashDays: deps.trashDays }),
        ),
      )
    },
    getDocument: (principal, documentId) => {
      const scope = toWorkspaceScope(principal, "get-document")
      return Promise.resolve(
        deps.writer.readOnly((db) => {
          const row = db
            .prepare(`${DOC_SELECT} where d.workspace_id = ? and d.id = ? and d.deleted_at is null`)
            .get(scope.workspaceId, documentId) as RawDocRow | undefined
          return row ? enrichDocumentRow({ db, workspaceId: scope.workspaceId, row, trashDays: deps.trashDays }) : null
        }),
      )
    },
    listVersions: (principal, documentId) => {
      const scope = toWorkspaceScope(principal, "list-document-versions")
      return Promise.resolve(deps.writer.readOnly((db) => listVersionsInDb(db, scope.workspaceId, documentId)))
    },
    updateDocument: (...args: Parameters<DocumentsService["updateDocument"]>) => {
      const [principal, documentId, patch, options] = args
      const ifMatch = options.ifMatch?.trim() ?? ""
      if (ifMatch.length === 0) return Promise.resolve({ status: "precondition_required" as const })
      const scope = toWorkspaceScope(principal, options.requestId)
      const nowIso = deps.clock.now().toISOString()
      return deps.writer.unitOfWork<PatchDocumentOutcome>((db) =>
        Promise.resolve(applyDocumentUpdateInTx({ db, deps, scope, documentId, patch, ifMatch, nowIso })),
      )
    },
    listLibrary: (principal, options) => {
      const scope = toWorkspaceScope(principal, "list-library")
      return Promise.resolve({
        data: deps.writer.readOnly((db) => listLibraryInDb({ db, workspaceId: scope.workspaceId, trash: options?.trash === true, trashDays: deps.trashDays })),
      })
    },
  }
}
