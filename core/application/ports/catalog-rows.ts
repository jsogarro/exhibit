import type { Id } from "../../domain/ids"

export type Actor =
  | { readonly kind: "user"; readonly userId: Id<"usr"> }
  | { readonly kind: "api_key"; readonly keyId: Id<"key">; readonly userId?: Id<"usr"> }
  | { readonly kind: "system"; readonly component: string }

export interface WorkspaceScope {
  readonly workspaceId: Id<"ws">
  readonly actor: Actor
  readonly requestId: string
}

export interface NormBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export type Cursor = string

export interface Page<T> {
  readonly rows: readonly T[]
  readonly nextCursor: Cursor | null
}

export interface CorpusMeta {
  readonly corpusId: string
  readonly schemaVersion: number
  readonly createdAt: string
}

export interface SourceRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"src">
  readonly kind: "upload" | "local_folder" | "s3_prefix"
  readonly name: string
  readonly configJson: string
  readonly state: "active" | "paused" | "error"
  readonly createdAt: string
}

export interface NewSource {
  readonly kind: "upload" | "local_folder" | "s3_prefix"
  readonly name: string
  readonly configJson: string
  readonly createdBy?: Id<"usr"> | null
}

export interface DocumentRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"doc">
  readonly sourceId: Id<"src">
  readonly locator: string
  readonly title: string | null
  readonly publishedVersionId: Id<"dv"> | null
  readonly createdAt: string
  readonly deletedAt: string | null
}

export interface NewDocument {
  readonly sourceId: Id<"src">
  readonly locator: string
  readonly title?: string | null
  readonly createdBy?: Id<"usr"> | null
}

export interface DocumentMetadata {
  readonly title?: string | null
}

export interface DocumentVersionRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"dv">
  readonly documentId: Id<"doc">
  readonly versionNo: number
  readonly pdfSha256: string
  readonly sizeBytes: number
  readonly state:
    | "received"
    | "queued"
    | "extracting"
    | "staged"
    | "published"
    | "superseded"
    | "rejected"
    | "failed"
  readonly createdAt: string
}

export interface NewDocumentVersion {
  readonly documentId: Id<"doc">
  readonly versionNo: number
  readonly pdfSha256: string
  readonly sizeBytes: number
  readonly pageCount?: number | null
  readonly state?: DocumentVersionRow["state"]
  readonly createdBy?: Id<"usr"> | null
}

export interface NewPage {
  readonly documentVersionId: Id<"dv">
  readonly pageNo: number
  readonly status: "pending" | "ok" | "blank" | "partial" | "refused" | "failed" | "skipped"
}

export interface ItemRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"itm">
  readonly documentId: Id<"doc">
  readonly kind: "chart" | "table"
  readonly createdAt: string
  readonly retiredAt: string | null
}

export interface NewItem {
  readonly documentId: Id<"doc">
  readonly kind: "chart" | "table"
}

export interface ItemVersionRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"itv">
  readonly itemId: Id<"itm">
  readonly documentVersionId: Id<"dv">
  readonly pageNo: number
  readonly ordinal: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly summary: string
  readonly status: "staged" | "live" | "superseded"
  readonly createdAt: string
}

export interface NewItemVersion {
  readonly itemId: Id<"itm">
  readonly documentVersionId: Id<"dv">
  readonly pageNo: number
  readonly ordinal: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly titlePrinted: boolean
  readonly summary: string
  readonly searchText: string
  readonly extractionMethod: string
  readonly status: "staged" | "live" | "superseded"
}

export interface BlobMetaInput {
  readonly sha256: string
  readonly sizeBytes: number
  readonly mime: string
  readonly storageKey: string
}

export interface CollectionRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"col">
  readonly name: string
  readonly description: string | null
  readonly ownerId: Id<"usr">
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt: string | null
}

export interface NewCollection {
  readonly name: string
  readonly description?: string | null
  readonly ownerId: Id<"usr">
}

export interface CommentRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"cmt">
  readonly targetType:
    | "item"
    | "dashboard"
    | "dashboard_tile"
    | "report"
    | "collection"
    | "series_lineage"
    | "ask"
  readonly targetId: string
  readonly anchorJson: string | null
  readonly authorId: Id<"usr">
  readonly body: string
  readonly createdAt: string
  readonly deletedAt: string | null
}

export interface NewComment {
  readonly targetType: CommentRow["targetType"]
  readonly targetId: string
  readonly anchorJson?: string | null
  readonly authorId: Id<"usr">
  readonly body: string
}

export interface SavedSearchRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"svs">
  readonly ownerId: Id<"usr">
  readonly name: string
  readonly queryJson: string
  readonly createdAt: string
  readonly deletedAt: string | null
}

export interface NewSavedSearch {
  readonly ownerId: Id<"usr">
  readonly name: string
  readonly queryJson: string
}

export interface AuditEventInput {
  readonly action: string
  readonly targetType?: string | null
  readonly targetId?: string | null
  readonly outcome?: "ok" | "denied" | "error"
  readonly detailsJson?: string
}

export interface IdempotencyDoneInput {
  readonly principalId: string
  readonly key: string
  readonly requestHash: Uint8Array
  readonly status: number
  readonly responseJson: string
  readonly expiresAt: string
  readonly claimedAt?: string
}

export type PolymorphicParentEntityType =
  | "item"
  | "dashboard"
  | "dashboard_tile"
  | "report"
  | "collection"
  | "series_lineage"
  | "family"
  | "saved_search"
  | "ask"
  | "user"
  | "workspace"

export interface PolymorphicParentRef {
  readonly entityType: PolymorphicParentEntityType
  readonly entityId: string
}
