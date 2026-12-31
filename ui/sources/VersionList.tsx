"use client"

import { useState } from "react"

import { EditDetails } from "../documents/EditDetails"
import { MoveToTrash } from "../documents/MoveToTrash"
import type { DocumentSummary } from "../documents/api"
import { SOURCES_STRINGS } from "../strings/sources"
import type { DocumentVersionSummary } from "./api"

export interface VersionListProps {
  readonly document: DocumentSummary
  readonly versions: readonly DocumentVersionSummary[] | null
  readonly loading: boolean
  readonly skippedPages?: readonly number[]
  readonly busy?: boolean
  readonly onReread: (versionId: string) => void
  readonly onRetryPage: (versionId: string, page: number) => void
  readonly onCancel: (versionId: string) => void
  readonly onDocumentUpdated: (doc: DocumentSummary) => void
  readonly onDocumentTrashed: (documentId: string) => void
  readonly onDocumentRestored: (documentId: string) => void
}

const CANCELABLE_STATES = new Set(["received", "queued", "extracting", "staged"])
const REREADABLE_STATES = new Set(["published", "failed"])

function formatDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date)
}

function versionStateWords(state: string): string {
  switch (state) {
    case "published":
      return "Ready"
    case "superseded":
      return "Earlier version"
    case "extracting":
      return "Reading"
    case "queued":
    case "received":
      return "Queued"
    case "staged":
      return "Paused"
    case "failed":
      return "Failed"
    case "rejected":
      return "Not added"
    default:
      return state
  }
}

function VersionRow({
  ver,
  isCurrent,
  showSkippedPages,
  skippedPages,
  busy,
  onReread,
  onRetryPage,
  onCancel,
}: {
  readonly ver: DocumentVersionSummary
  readonly isCurrent: boolean
  readonly showSkippedPages: boolean
  readonly skippedPages?: readonly number[]
  readonly busy: boolean
  readonly onReread: (versionId: string) => void
  readonly onRetryPage: (versionId: string, page: number) => void
  readonly onCancel: (versionId: string) => void
}) {
  const canCancel = CANCELABLE_STATES.has(ver.state)
  const canReread = REREADABLE_STATES.has(ver.state)
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 rounded border border-hairline bg-surface-2 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-ink">
          {SOURCES_STRINGS.documents.versionPrefix} {String(ver.versionNo)}
        </span>
        {isCurrent ? (
          <span className="rounded-pill bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent-ink">
            {SOURCES_STRINGS.documents.currentBadge}
          </span>
        ) : null}
        <span className="text-muted">· {versionStateWords(ver.state)}</span>
        <span className="tabular-nums text-muted">· {formatDate(ver.createdAt)}</span>
        {ver.pageCount === null ? null : (
          <span className="tabular-nums text-muted">
            · {String(ver.pageCount)} {ver.pageCount === 1 ? "page" : SOURCES_STRINGS.documents.pagesUnit}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {showSkippedPages && skippedPages && skippedPages.length > 0
          ? skippedPages.map((pg) => (
              <button
                key={pg}
                type="button"
                disabled={busy}
                onClick={() => { onRetryPage(ver.id, pg) }}
                className="inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
              >
                {SOURCES_STRINGS.status.retryPagePrefix} {String(pg)}
              </button>
            ))
          : null}
        {canReread ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => { onReread(ver.id) }}
            className="inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
          >
            {SOURCES_STRINGS.documents.reread}
          </button>
        ) : null}
        {canCancel ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => { onCancel(ver.id) }}
            className="inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-bad hover:bg-bad-soft disabled:opacity-50"
          >
            {SOURCES_STRINGS.documents.cancel}
          </button>
        ) : null}
      </div>
    </li>
  )
}

export function VersionsBody(props: {
  readonly loading: boolean
  readonly versions: readonly DocumentVersionSummary[] | null
  readonly publishedVersionId: string | null
  readonly skippedPages?: readonly number[]
  readonly busy: boolean
  readonly onReread: (versionId: string) => void
  readonly onRetryPage: (versionId: string, page: number) => void
  readonly onCancel: (versionId: string) => void
}) {
  if (props.loading) return <p className="m-0 text-sm text-muted">Loading…</p>
  if (!props.versions || props.versions.length === 0) {
    return <p className="m-0 text-sm text-muted">{SOURCES_STRINGS.documents.noVersions}</p>
  }
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0">
      {props.versions.map((ver, idx) => (
        <VersionRow
          key={ver.id}
          ver={ver}
          isCurrent={ver.id === props.publishedVersionId || idx === 0}
          showSkippedPages={idx === 0}
          skippedPages={props.skippedPages}
          busy={props.busy}
          onReread={props.onReread}
          onRetryPage={props.onRetryPage}
          onCancel={props.onCancel}
        />
      ))}
    </ul>
  )
}

export function VersionList({
  document,
  versions,
  loading,
  skippedPages,
  busy = false,
  onReread,
  onRetryPage,
  onCancel,
  onDocumentUpdated,
  onDocumentTrashed,
  onDocumentRestored,
}: VersionListProps) {
  const [editOpen, setEditOpen] = useState(false)
  const displayTitle = document.title ?? document.locator

  return (
    <div className="mt-3 border-t border-hairline pt-3">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold text-ink">{SOURCES_STRINGS.documents.versionsHeading}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => { setEditOpen(true) }}
            className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
          >
            {SOURCES_STRINGS.documents.editDetails}
          </button>
          <MoveToTrash
            documentId={document.id}
            documentTitle={displayTitle}
            onTrashed={onDocumentTrashed}
            onRestored={onDocumentRestored}
          />
        </div>
      </div>

      <VersionsBody
        loading={loading}
        versions={versions}
        publishedVersionId={document.publishedVersionId}
        skippedPages={skippedPages}
        busy={busy}
        onReread={onReread}
        onRetryPage={onRetryPage}
        onCancel={onCancel}
      />

      <EditDetails
        open={editOpen}
        documentId={document.id}
        onClose={() => { setEditOpen(false) }}
        onSaved={onDocumentUpdated}
      />
    </div>
  )
}
