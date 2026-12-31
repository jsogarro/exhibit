import type { Id } from "../../domain/ids"
import type {
  CollectionRow,
  CommentRow,
  DocumentRow,
  DocumentVersionRow,
  ItemRow,
  ItemVersionRow,
  SavedSearchRow,
  SourceRow,
} from "../../application/ports/catalog"
import type { JobRow } from "../../application/ports/jobs"

export interface RawSourceRow {
  readonly workspace_id: string
  readonly id: string
  readonly kind: string
  readonly name: string
  readonly config_json: string
  readonly state: string
  readonly created_at: string
}

export interface RawDocumentRow {
  readonly workspace_id: string
  readonly id: string
  readonly source_id: string
  readonly locator: string
  readonly title: string | null
  readonly published_version_id: string | null
  readonly created_at: string
  readonly deleted_at: string | null
}

export interface RawDocumentVersionRow {
  readonly workspace_id: string
  readonly id: string
  readonly document_id: string
  readonly version_no: number
  readonly pdf_sha256: string
  readonly size_bytes: number
  readonly state: string
  readonly created_at: string
}

export interface RawItemRow {
  readonly workspace_id: string
  readonly id: string
  readonly document_id: string
  readonly kind: string
  readonly created_at: string
  readonly retired_at: string | null
}

export interface RawItemVersionRow {
  readonly workspace_id: string
  readonly id: string
  readonly item_id: string
  readonly document_version_id: string
  readonly page_no: number
  readonly ordinal: number
  readonly kind: string
  readonly title: string
  readonly summary: string
  readonly status: string
  readonly created_at: string
}

export interface RawCollectionRow {
  readonly workspace_id: string
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly owner_id: string
  readonly created_at: string
  readonly updated_at: string
  readonly deleted_at: string | null
}

export interface RawCommentRow {
  readonly workspace_id: string
  readonly id: string
  readonly target_type: string
  readonly target_id: string
  readonly anchor_json: string | null
  readonly author_id: string
  readonly body: string
  readonly created_at: string
  readonly deleted_at: string | null
}

export interface RawSavedSearchRow {
  readonly workspace_id: string
  readonly id: string
  readonly owner_id: string
  readonly name: string
  readonly query_json: string
  readonly created_at: string
  readonly deleted_at: string | null
}

export interface RawJobRow {
  readonly workspace_id: string
  readonly id: string
  readonly type: string
  readonly state: string
  readonly priority: number
  readonly run_after: string
  readonly attempts: number
  readonly max_attempts: number
  readonly idempotency_key: string
  readonly payload_json: string
  readonly result_json: string | null
  readonly error_json: string | null
  readonly lease_owner: string | null
  readonly lease_expires_at: string | null
  readonly heartbeat_at: string | null
  readonly cancel_requested_at: string | null
  readonly parent_job_id: string | null
  readonly budget_micros: number | null
  readonly spent_micros: number
  readonly actor_json: string | null
  readonly progress_json: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly finished_at: string | null
}

export function mapSource(row: RawSourceRow): SourceRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"src">,
    kind: row.kind as SourceRow["kind"],
    name: row.name,
    configJson: row.config_json,
    state: row.state as SourceRow["state"],
    createdAt: row.created_at,
  }
}

export function mapDocument(row: RawDocumentRow): DocumentRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"doc">,
    sourceId: row.source_id as Id<"src">,
    locator: row.locator,
    title: row.title,
    publishedVersionId: row.published_version_id as Id<"dv"> | null,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  }
}

export function mapDocumentVersion(row: RawDocumentVersionRow): DocumentVersionRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"dv">,
    documentId: row.document_id as Id<"doc">,
    versionNo: row.version_no,
    pdfSha256: row.pdf_sha256,
    sizeBytes: row.size_bytes,
    state: row.state as DocumentVersionRow["state"],
    createdAt: row.created_at,
  }
}

export function mapItem(row: RawItemRow): ItemRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"itm">,
    documentId: row.document_id as Id<"doc">,
    kind: row.kind as ItemRow["kind"],
    createdAt: row.created_at,
    retiredAt: row.retired_at,
  }
}

export function mapItemVersion(row: RawItemVersionRow): ItemVersionRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"itv">,
    itemId: row.item_id as Id<"itm">,
    documentVersionId: row.document_version_id as Id<"dv">,
    pageNo: row.page_no,
    ordinal: row.ordinal,
    kind: row.kind as ItemVersionRow["kind"],
    title: row.title,
    summary: row.summary,
    status: row.status as ItemVersionRow["status"],
    createdAt: row.created_at,
  }
}

export function mapCollection(row: RawCollectionRow): CollectionRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"col">,
    name: row.name,
    description: row.description,
    ownerId: row.owner_id as Id<"usr">,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  }
}

export function mapComment(row: RawCommentRow): CommentRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"cmt">,
    targetType: row.target_type as CommentRow["targetType"],
    targetId: row.target_id,
    anchorJson: row.anchor_json,
    authorId: row.author_id as Id<"usr">,
    body: row.body,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  }
}

export function mapSavedSearch(row: RawSavedSearchRow): SavedSearchRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"svs">,
    ownerId: row.owner_id as Id<"usr">,
    name: row.name,
    queryJson: row.query_json,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  }
}

export function mapJob(row: RawJobRow): JobRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"job">,
    type: row.type,
    state: row.state as JobRow["state"],
    priority: row.priority,
    runAfter: row.run_after,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    idempotencyKey: row.idempotency_key,
    payloadJson: row.payload_json,
    resultJson: row.result_json,
    errorJson: row.error_json,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    cancelRequestedAt: row.cancel_requested_at,
    parentJobId: row.parent_job_id as Id<"job"> | null,
    budgetMicros: row.budget_micros,
    spentMicros: row.spent_micros,
    actorJson: row.actor_json,
    progressJson: row.progress_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  }
}
