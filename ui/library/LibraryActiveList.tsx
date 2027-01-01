"use client"

import { useState } from "react"

import type { ApiClient } from "../api/client"
import { EditDetails } from "../documents/EditDetails"
import { MoveToTrash } from "../documents/MoveToTrash"
import type { DocumentSummary } from "../documents/api"
import type { DocumentVersionSummary } from "../sources/api"
import type { LiveDocumentState } from "../sources/job-tracking-helpers"
import { StatusLine } from "../sources/StatusLine"
import { VersionsBody } from "../sources/VersionList"
import { LIBRARY_STRINGS } from "../strings/library"
import { SOURCES_STRINGS } from "../strings/sources"
import { formatDocumentMetadata, formatItemCount } from "./format"
import { LibraryChatSelectionBar } from "./LibraryChatSelectionBar"
import type { LibraryActionHandlers } from "./useLibraryController"

const ACTIVE_DOC_STATES = new Set(["queued", "reading"])

export interface LibraryActiveListProps {
  readonly documents: readonly DocumentSummary[]
  readonly loading: boolean
  readonly trashedCount: number
  readonly client: ApiClient
  readonly liveByDoc: Readonly<Record<string, LiveDocumentState | undefined>>
  readonly failureDetailByDoc: Readonly<Record<string, string | undefined>>
  readonly expandedDocId: string | null
  readonly versionsByDoc: Readonly<Record<string, readonly DocumentVersionSummary[] | undefined>>
  readonly loadingVersionsDocId: string | null
  readonly busyDocId: string | null
  readonly handlers: LibraryActionHandlers
  readonly onOpenTrash: () => void
}

function LibraryRowActions(props: {
  readonly doc: DocumentSummary
  readonly titleText: string
  readonly client: ApiClient
  readonly expanded: boolean
  readonly onOpenEdit: () => void
  readonly onToggleExpand: () => void
  readonly onDocumentTrashed: (docId: string) => void
  readonly onDocumentRestored: () => void
}) {
  const { doc, titleText, client, expanded } = props
  return (
    <div className="flex max-w-full flex-wrap items-center gap-2">
      {doc.publishedVersionId ? (
        <>
          <a
            href={`/chat?docs=${encodeURIComponent(doc.id)}`}
            className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
          >
            {LIBRARY_STRINGS.chatWithDoc}
          </a>
          <a
            href={`/?doc=${encodeURIComponent(doc.id)}`}
            className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
          >
            {LIBRARY_STRINGS.viewResults}
          </a>
        </>
      ) : null}
      <button
        type="button"
        onClick={props.onOpenEdit}
        className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
      >
        {SOURCES_STRINGS.documents.editDetails}
      </button>
      <MoveToTrash
        documentId={doc.id}
        documentTitle={titleText}
        client={client}
        onTrashed={props.onDocumentTrashed}
        onRestored={props.onDocumentRestored}
      />
      <button
        type="button"
        data-doc-toggle={doc.id}
        aria-expanded={expanded}
        onClick={props.onToggleExpand}
        className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
      >
        {expanded ? SOURCES_STRINGS.documents.collapse : SOURCES_STRINGS.documents.expand}
      </button>
    </div>
  )
}

function LibraryDocumentRow(props: {
  readonly doc: DocumentSummary
  readonly client: ApiClient
  readonly live?: LiveDocumentState
  readonly failureDetail?: string
  readonly expanded: boolean
  readonly versions: readonly DocumentVersionSummary[] | null
  readonly loadingVersions: boolean
  readonly busy: boolean
  readonly selectedForChat: boolean
  readonly onToggleSelectForChat: (docId: string) => void
  readonly handlers: LibraryActionHandlers
}) {
  const {
    doc,
    client,
    live,
    failureDetail,
    expanded,
    versions,
    loadingVersions,
    busy,
    selectedForChat,
    onToggleSelectForChat,
    handlers,
  } = props
  const [editOpen, setEditOpen] = useState(false)
  const effectiveState =
    live?.displayOverride && ACTIVE_DOC_STATES.has(doc.displayState) ? live.displayOverride : doc.displayState
  const titleText = doc.title ?? doc.locator
  const metaLine = formatDocumentMetadata(doc)

  return (
    <li
      data-testid="library-document-row"
      data-doc-id={doc.id}
      className={`px-4 py-3.5 ${effectiveState === "needs_review" ? "bg-warn-soft/50" : ""}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 max-w-full flex-1 items-start gap-3">
          {doc.publishedVersionId ? (
            <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center">
              <input
                type="checkbox"
                checked={selectedForChat}
                aria-label={LIBRARY_STRINGS.selectForChatLabel(titleText)}
                onChange={() => { onToggleSelectForChat(doc.id) }}
                className="h-6 w-6 cursor-pointer rounded-sm border border-control-border accent-accent"
              />
            </span>
          ) : null}
          <div className="min-w-0 max-w-full flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <p className="m-0 min-w-0 max-w-full break-words font-medium text-ink">{titleText}</p>
              <span data-testid="library-doc-item-count" className="text-xs tabular-nums text-muted">
                {formatItemCount(doc.itemCount)}
              </span>
            </div>
            {metaLine ? <p className="m-0 mt-0.5 min-w-0 max-w-full break-words text-xs text-muted">{metaLine}</p> : null}
            <div className="mt-1.5">
              <StatusLine
                displayState={effectiveState}
                estimate={doc.estimate}
                progress={live?.progress}
                skippedPages={live?.skippedPages}
                failureDetail={failureDetail}
                busy={busy}
                onStart={() => { handlers.onStart(doc) }}
                onCancelAwaiting={() => { handlers.onCancel(doc) }}
                onReapprove={(budgetMicros) => { handlers.onReapprove(doc, budgetMicros) }}
                onRetry={() => { handlers.onRetry(doc) }}
                onReread={() => { handlers.onReread(doc) }}
                onRetryPage={(page) => { handlers.onRetryPage(doc, page) }}
              />
            </div>
          </div>
        </div>
        <LibraryRowActions
          doc={doc}
          titleText={titleText}
          client={client}
          expanded={expanded}
          onOpenEdit={() => { setEditOpen(true) }}
          onToggleExpand={() => { handlers.onToggleExpand(doc.id) }}
          onDocumentTrashed={handlers.onDocumentTrashed}
          onDocumentRestored={handlers.onDocumentRestored}
        />
      </div>
      {expanded ? (
        <div className="mt-3 border-t border-hairline pt-3">
          <h2 className="mb-2 mt-0 text-sm font-semibold text-ink">{SOURCES_STRINGS.documents.versionsHeading}</h2>
          <VersionsBody
            loading={loadingVersions}
            versions={versions}
            publishedVersionId={doc.publishedVersionId}
            skippedPages={live?.skippedPages}
            busy={busy}
            onReread={(vid) => { handlers.onReread(doc, vid) }}
            onRetryPage={(vid, page) => { handlers.onRetryPage(doc, page, vid) }}
            onCancel={(vid) => { handlers.onCancel(doc, vid) }}
          />
        </div>
      ) : null}
      <EditDetails open={editOpen} documentId={doc.id} client={client} onClose={() => { setEditOpen(false) }} onSaved={handlers.onDocumentUpdated} />
    </li>
  )
}

export function LibraryActiveList(props: LibraryActiveListProps) {
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])

  if (props.loading) return <p className="m-0 text-sm text-muted">{LIBRARY_STRINGS.loading}</p>

  if (props.documents.length === 0) {
    return (
      <div
        data-testid="library-empty-active"
        className="flex flex-col items-start gap-3 rounded-lg border border-hairline bg-surface p-5 shadow-sh-1"
      >
        <p className="m-0 text-sm text-muted">{LIBRARY_STRINGS.emptyActive}</p>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href="/sources"
            className="inline-flex min-h-[34px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover"
          >
            {LIBRARY_STRINGS.addPdfs}
          </a>
          {props.trashedCount > 0 ? (
            <button
              type="button"
              onClick={props.onOpenTrash}
              className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
            >
              {`${LIBRARY_STRINGS.trashTab} (${String(props.trashedCount)})`}
            </button>
          ) : null}
        </div>
      </div>
    )
  }

  const publishedIdSet = new Set(props.documents.filter((d) => d.publishedVersionId).map((d) => d.id))
  const activeSelected = selectedIds.filter((id) => publishedIdSet.has(id))
  const selectedSet = new Set(activeSelected)

  const toggleSelect = (docId: string): void => {
    setSelectedIds((prev) => (prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]))
  }

  return (
    <div className="flex flex-col gap-3">
      <LibraryChatSelectionBar selectedIds={activeSelected} onClear={() => { setSelectedIds([]) }} />
      <ul className="m-0 flex list-none flex-col divide-y divide-hairline rounded-lg border border-hairline bg-surface p-0 shadow-sh-1">
        {props.documents.map((doc) => (
          <LibraryDocumentRow
            key={doc.id}
            doc={doc}
            client={props.client}
            live={props.liveByDoc[doc.id]}
            failureDetail={props.failureDetailByDoc[doc.id]}
            expanded={props.expandedDocId === doc.id}
            versions={props.versionsByDoc[doc.id] ?? null}
            loadingVersions={props.loadingVersionsDocId === doc.id}
            busy={props.busyDocId === doc.id}
            selectedForChat={selectedSet.has(doc.id)}
            onToggleSelectForChat={toggleSelect}
            handlers={props.handlers}
          />
        ))}
      </ul>
    </div>
  )
}
