import { canonicalizeJcs } from "../../domain/ai/jcs"
import type { Hasher, Id } from "../../domain/ids"
import type { SqlDbLike } from "../deletion/types"
import { ConversationServiceError } from "./errors"

export type PinnedSourceStatus = "valid" | "missing" | "trashed" | "superseded" | "changed"

export interface SourceSelectionInput {
  readonly documentId: string
  readonly documentVersionId: string
}

export interface ResolvedPinSource {
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly versionNo: number
  readonly title: string | null
  readonly locator: string
  readonly pdfDigest: string
  readonly manifestDigest: string | null
  readonly contentRevision: string
}

export interface PinnedSourceView {
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly versionNo: number
  readonly title: string | null
  readonly locator: string | null
  readonly contentRevision: string
  readonly status: PinnedSourceStatus
}

export interface ScopeEvaluation {
  readonly scopeStatus: "valid" | "stale"
  readonly sources: readonly PinnedSourceView[]
  readonly allowedVersionIds: ReadonlySet<string>
}

interface RawVersionRow {
  readonly id: string
  readonly document_id: string
  readonly version_no: number
  readonly pdf_sha256: string
  readonly manifest_sha256: string | null
  readonly state: string
  readonly publish_seq: number | null
  readonly extractor_fingerprint: string | null
  readonly doc_title: string | null
  readonly doc_locator: string
  readonly published_version_id: string | null
  readonly deleted_at: string | null
}

interface RawPinnedRow {
  readonly document_id: string
  readonly document_version_id: string
  readonly version_no: number
  readonly pdf_digest: string
  readonly manifest_digest: string | null
  readonly content_revision: string
  readonly doc_title: string | null
  readonly doc_locator: string | null
  readonly doc_deleted_at: string | null
  readonly published_version_id: string | null
  readonly dv_state: string | null
}

interface DvRevisionRow {
  readonly id: string
  readonly document_id: string
  readonly version_no: number
  readonly pdf_sha256: string
  readonly manifest_sha256: string | null
  readonly state: string
  readonly publish_seq: number | null
  readonly extractor_fingerprint: string | null
}

export function computeEditionRevision(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly documentVersionId: string; readonly hasher: Hasher },
): string | null {
  const { workspaceId, documentVersionId, hasher } = params
  const dv = db
    .prepare(
      `select id, document_id, version_no, pdf_sha256, manifest_sha256, state, publish_seq, extractor_fingerprint
       from document_version where workspace_id = ? and id = ?`,
    )
    .get(workspaceId, documentVersionId) as DvRevisionRow | undefined
  if (!dv) return null
  const pages = db
    .prepare("select page_no, status, text_sha256, artifact_id from page where workspace_id = ? and document_version_id = ? order by page_no asc")
    .all(workspaceId, documentVersionId)
  const items = db
    .prepare("select id, page_no, ordinal, status, acl_scope from item_version where workspace_id = ? and document_version_id = ? and status = 'live' order by page_no asc, ordinal asc, id asc")
    .all(workspaceId, documentVersionId)
  return hasher.sha256(
    canonicalizeJcs({
      documentId: dv.document_id,
      documentVersionId: dv.id,
      versionNo: dv.version_no,
      pdfSha256: dv.pdf_sha256,
      manifestSha256: dv.manifest_sha256,
      publishSeq: dv.publish_seq,
      extractorFingerprint: dv.extractor_fingerprint,
      pages,
      items,
    }),
  )
}

function loadPublishedSource(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly sel: SourceSelectionInput; readonly hasher: Hasher },
): ResolvedPinSource {
  const { workspaceId, sel, hasher } = params
  const row = db
    .prepare(
      `select dv.id, dv.document_id, dv.version_no, dv.pdf_sha256, dv.manifest_sha256, dv.state,
              dv.publish_seq, dv.extractor_fingerprint, d.title as doc_title, d.locator as doc_locator,
              d.published_version_id, d.deleted_at
       from document_version dv
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where dv.workspace_id = ? and dv.document_id = ? and dv.id = ?`,
    )
    .get(workspaceId, sel.documentId, sel.documentVersionId) as RawVersionRow | undefined
  if (!row || row.deleted_at !== null) {
    throw new ConversationServiceError({
      status: 404,
      code: "not_found",
      title: "Selected PDF not found",
      detail: "One or more selected PDF editions do not exist or are in trash.",
    })
  }
  if (row.state !== "published" || row.published_version_id !== row.id) {
    throw new ConversationServiceError({
      status: 409,
      code: "conflict",
      title: "Selected PDF is not published",
      detail: "Conversations may only pin currently published PDF editions.",
    })
  }
  const contentRevision = computeEditionRevision(db, { workspaceId, documentVersionId: row.id, hasher })
  if (!contentRevision) {
    throw new ConversationServiceError({ status: 404, code: "not_found", title: "Selected PDF version unavailable" })
  }
  return {
    documentId: row.document_id as Id<"doc">,
    documentVersionId: row.id as Id<"dv">,
    versionNo: row.version_no,
    title: row.doc_title,
    locator: row.doc_locator,
    pdfDigest: row.pdf_sha256,
    manifestDigest: row.manifest_sha256,
    contentRevision,
  }
}

export function resolveNewConversationSources(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly inputs: readonly SourceSelectionInput[]; readonly hasher: Hasher },
): { readonly sources: readonly ResolvedPinSource[]; readonly scopeFingerprint: string } {
  const { workspaceId, inputs, hasher } = params
  if (inputs.length === 0) {
    throw new ConversationServiceError({ status: 400, code: "invalid_parameter", title: "At least one published PDF is required" })
  }
  const seenDocs = new Set<string>()
  const seenVersions = new Set<string>()
  for (const s of inputs) {
    if (seenDocs.has(s.documentId) || seenVersions.has(s.documentVersionId)) {
      throw new ConversationServiceError({
        status: 400,
        code: "invalid_parameter",
        title: "Duplicate PDF selection",
        detail: "Each selected document may appear at most once in a conversation.",
      })
    }
    seenDocs.add(s.documentId)
    seenVersions.add(s.documentVersionId)
  }
  const resolved = inputs
    .map((sel) => loadPublishedSource(db, { workspaceId, sel, hasher }))
    .toSorted((a, b) => a.documentId.localeCompare(b.documentId) || a.documentVersionId.localeCompare(b.documentVersionId))
  const scopeFingerprint = hasher.sha256(
    canonicalizeJcs(
      resolved.map((s) => ({ documentId: s.documentId, documentVersionId: s.documentVersionId, contentRevision: s.contentRevision })),
    ),
  )
  return { sources: resolved, scopeFingerprint }
}

function classifyPinnedRow(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly row: RawPinnedRow; readonly hasher: Hasher },
): PinnedSourceStatus {
  const { workspaceId, row, hasher } = params
  if (row.doc_locator === null || row.dv_state === null) return "missing"
  if (row.doc_deleted_at !== null) return "trashed"
  if (row.dv_state !== "published" || row.published_version_id !== row.document_version_id) return "superseded"
  const currentRev = computeEditionRevision(db, { workspaceId, documentVersionId: row.document_version_id, hasher })
  if (currentRev !== row.content_revision) return "changed"
  return "valid"
}

export function evaluatePinnedScope(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly conversationId: string
    readonly expectedSourceCount: number
    readonly hasher: Hasher
  },
): ScopeEvaluation {
  const { workspaceId, conversationId, expectedSourceCount, hasher } = params
  const rows = db
    .prepare(
      `select cs.document_id, cs.document_version_id, cs.version_no, cs.pdf_digest, cs.manifest_digest, cs.content_revision,
              d.title as doc_title, d.locator as doc_locator, d.deleted_at as doc_deleted_at, d.published_version_id,
              dv.state as dv_state
       from conversation_source cs
       left join document d on d.workspace_id = cs.workspace_id and d.id = cs.document_id
       left join document_version dv on dv.workspace_id = cs.workspace_id and dv.id = cs.document_version_id
       where cs.workspace_id = ? and cs.conversation_id = ?
       order by cs.document_id asc, cs.document_version_id asc`,
    )
    .all(workspaceId, conversationId) as RawPinnedRow[]

  const sources: PinnedSourceView[] = rows.map((row) => ({
    documentId: row.document_id as Id<"doc">,
    documentVersionId: row.document_version_id as Id<"dv">,
    versionNo: row.version_no,
    title: row.doc_title,
    locator: row.doc_locator,
    contentRevision: row.content_revision,
    status: classifyPinnedRow(db, { workspaceId, row, hasher }),
  }))

  const allValid = sources.length === expectedSourceCount && sources.length > 0 && sources.every((s) => s.status === "valid")
  return {
    scopeStatus: allValid ? "valid" : "stale",
    sources,
    allowedVersionIds: new Set(sources.filter((s) => s.status === "valid").map((s) => s.documentVersionId)),
  }
}
