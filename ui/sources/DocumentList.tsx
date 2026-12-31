"use client"

import type { DocumentSummary } from "../documents/api"
import { SOURCES_STRINGS } from "../strings/sources"
import type { DocumentVersionSummary } from "./api"
import type { LiveDocumentState } from "./job-tracking-helpers"
import { StatusLine } from "./StatusLine"
import { VersionList } from "./VersionList"

const ACTIVE_DOC_STATES = new Set(["queued", "reading"])

export interface DocumentListHandlers {
  readonly onToggleExpand: (docId: string) => void
  readonly onStart: (doc: DocumentSummary) => void
  readonly onReapprove: (doc: DocumentSummary, budgetMicros: number) => void
  readonly onRetry: (doc: DocumentSummary) => void
  readonly onReread: (doc: DocumentSummary, versionId?: string) => void
  readonly onRetryPage: (doc: DocumentSummary, page: number, versionId?: string) => void
  readonly onCancel: (doc: DocumentSummary, versionId?: string) => void
  readonly onDocumentUpdated: (updated: DocumentSummary) => void
  readonly onDocumentTrashed: (docId: string) => void
  readonly onDocumentRestored: () => void
}

export interface DocumentListProps {
  readonly documents: readonly DocumentSummary[]
  readonly loading: boolean
  readonly liveByDoc: Readonly<Record<string, LiveDocumentState | undefined>>
  readonly failureDetailByDoc?: Readonly<Record<string, string | undefined>>
  readonly expandedDocId: string | null
  readonly versionsByDoc: Readonly<Record<string, readonly DocumentVersionSummary[] | undefined>>
  readonly loadingVersionsDocId: string | null
  readonly busyDocId: string | null
  readonly handlers: DocumentListHandlers
}

function DocumentRow({
  doc,
  live,
  failureDetail,
  expanded,
  versions,
  loadingVersions,
  busy,
  handlers,
}: {
  readonly doc: DocumentSummary
  readonly live?: LiveDocumentState
  readonly failureDetail?: string
  readonly expanded: boolean
  readonly versions: readonly DocumentVersionSummary[] | null
  readonly loadingVersions: boolean
  readonly busy: boolean
  readonly handlers: DocumentListHandlers
}) {
  const effectiveState =
    live?.displayOverride && ACTIVE_DOC_STATES.has(doc.displayState)
      ? live.displayOverride
      : doc.displayState
  const titleText = doc.title ?? doc.locator

  return (
    <li
      data-testid="document-row"
      className={`px-4 py-3.5 ${effectiveState === "needs_review" ? "bg-warn-soft/50" : ""}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="m-0 font-medium text-ink">{titleText}</p>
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

        <button
          type="button"
          data-doc-toggle={doc.id}
          aria-expanded={expanded}
          onClick={() => { handlers.onToggleExpand(doc.id) }}
          className="inline-flex min-h-[34px] shrink-0 items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
        >
          {expanded ? SOURCES_STRINGS.documents.collapse : SOURCES_STRINGS.documents.expand}
        </button>
      </div>

      {expanded ? (
        <VersionList
          document={doc}
          versions={versions}
          loading={loadingVersions}
          skippedPages={live?.skippedPages}
          busy={busy}
          onReread={(vid) => { handlers.onReread(doc, vid) }}
          onRetryPage={(vid, page) => { handlers.onRetryPage(doc, page, vid) }}
          onCancel={(vid) => { handlers.onCancel(doc, vid) }}
          onDocumentUpdated={handlers.onDocumentUpdated}
          onDocumentTrashed={handlers.onDocumentTrashed}
          onDocumentRestored={handlers.onDocumentRestored}
        />
      ) : null}
    </li>
  )
}

function DocumentListBody(props: DocumentListProps) {
  if (props.loading) return <p className="m-0 text-sm text-muted">Loading…</p>
  if (props.documents.length === 0) {
    return (
      <p className="m-0 rounded-lg border border-hairline bg-surface p-5 text-sm text-muted">
        {SOURCES_STRINGS.documents.empty}
      </p>
    )
  }
  return (
    <ul className="m-0 flex list-none flex-col divide-y divide-hairline rounded-lg border border-hairline bg-surface p-0 shadow-sh-1">
      {props.documents.map((doc) => (
        <DocumentRow
          key={doc.id}
          doc={doc}
          live={props.liveByDoc[doc.id]}
          failureDetail={props.failureDetailByDoc?.[doc.id]}
          expanded={props.expandedDocId === doc.id}
          versions={props.versionsByDoc[doc.id] ?? null}
          loadingVersions={props.loadingVersionsDocId === doc.id}
          busy={props.busyDocId === doc.id}
          handlers={props.handlers}
        />
      ))}
    </ul>
  )
}

export function DocumentList(props: DocumentListProps) {
  return (
    <section aria-labelledby="sources-documents-heading" className="flex flex-col gap-3">
      <h2
        id="sources-documents-heading"
        tabIndex={-1}
        className="m-0 text-base font-semibold text-ink focus:outline-none"
      >
        {SOURCES_STRINGS.documents.sectionHeading}
      </h2>
      <DocumentListBody {...props} />
    </section>
  )
}
