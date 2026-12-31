"use client"

import type { DocumentSummary } from "../documents/api"
import { ProblemMessage } from "../problems/ProblemMessage"
import { LIBRARY_STRINGS } from "../strings/library"
import { formatDocumentMetadata, formatItemCount, formatUtcDate } from "./format"
import type { RestoreFailure } from "./useLibraryController"

export interface LibraryTrashListProps {
  readonly documents: readonly DocumentSummary[]
  readonly loading: boolean
  readonly restoringDocId: string | null
  readonly restoreFailure: RestoreFailure | null
  readonly onRestore: (docId: string) => void
  readonly onReturnToActive: () => void
  readonly onRefresh: () => void
}

function RestoreErrorBanner({
  failure,
  onRefresh,
}: {
  readonly failure: RestoreFailure
  readonly onRefresh: () => void
}) {
  const { problem } = failure
  if (problem.status === 409 && /expired/i.test(problem.detail)) {
    return (
      <div
        role="alert"
        data-testid="trash-restore-error"
        className="rounded-lg border border-bad bg-bad-soft px-4 py-3 text-sm text-bad"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <p className="m-0 font-medium">
              {LIBRARY_STRINGS.restoreExpiredHeading} {problem.detail || LIBRARY_STRINGS.restoreExpiredFallback}
            </p>
            <p className="m-0 text-xs">{LIBRARY_STRINGS.restoreExpiredHint}</p>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
          >
            {LIBRARY_STRINGS.refresh}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div data-testid="trash-restore-error">
      <ProblemMessage problem={problem} blocking onAction={onRefresh} />
    </div>
  )
}

function TrashDocumentRow({
  doc,
  restoring,
  onRestore,
}: {
  readonly doc: DocumentSummary
  readonly restoring: boolean
  readonly onRestore: (docId: string) => void
}) {
  const titleText = doc.title ?? doc.locator
  const metaLine = formatDocumentMetadata(doc)
  const trashedDate = formatUtcDate(doc.deletedAt)
  const purgeDate = formatUtcDate(doc.purgeAt)

  return (
    <li
      data-testid="trash-document-row"
      data-doc-id={doc.id}
      className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5"
    >
      <div className="min-w-0 max-w-full flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <p className="m-0 min-w-0 max-w-full break-words font-medium text-ink">{titleText}</p>
          <span className="text-xs tabular-nums text-muted">{formatItemCount(doc.itemCount)}</span>
        </div>
        {metaLine ? <p className="m-0 mt-0.5 min-w-0 max-w-full break-words text-xs text-muted">{metaLine}</p> : null}
        <p className="m-0 mt-1 text-xs tabular-nums text-muted">
          {trashedDate ? `${LIBRARY_STRINGS.trashedOnPrefix} ${trashedDate}` : null}
          {trashedDate && purgeDate ? " · " : null}
          {purgeDate ? `${LIBRARY_STRINGS.scheduledRemovalPrefix} ${purgeDate}` : null}
        </p>
      </div>

      <button
        type="button"
        disabled={restoring}
        aria-busy={restoring || undefined}
        onClick={() => { onRestore(doc.id) }}
        className="inline-flex min-h-[34px] shrink-0 items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
      >
        {restoring ? LIBRARY_STRINGS.restoring : LIBRARY_STRINGS.restore}
      </button>
    </li>
  )
}

export function LibraryTrashList(props: LibraryTrashListProps) {
  if (props.loading) return <p className="m-0 text-sm text-muted">{LIBRARY_STRINGS.loading}</p>

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={props.onReturnToActive}
          className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
        >
          {LIBRARY_STRINGS.backToActive}
        </button>
      </div>

      {props.restoreFailure ? (
        <RestoreErrorBanner failure={props.restoreFailure} onRefresh={props.onRefresh} />
      ) : null}

      {props.documents.length === 0 ? (
        <p
          data-testid="library-empty-trash"
          className="m-0 rounded-lg border border-hairline bg-surface p-5 text-sm text-muted shadow-sh-1"
        >
          {LIBRARY_STRINGS.emptyTrash}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-hairline rounded-lg border border-hairline bg-surface p-0 shadow-sh-1">
          {props.documents.map((doc) => (
            <TrashDocumentRow
              key={doc.id}
              doc={doc}
              restoring={props.restoringDocId === doc.id}
              onRestore={props.onRestore}
            />
          ))}
        </ul>
      )}
    </div>
  )
}
