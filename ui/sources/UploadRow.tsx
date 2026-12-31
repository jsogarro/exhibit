"use client"

import type { CSSProperties } from "react"

import { ProblemMessage } from "../problems/ProblemMessage"
import { SOURCES_STRINGS } from "../strings/sources"
import { formatEstimate } from "./status-line"
import type { UploadFileProgress } from "./upload"

export interface UploadRowItem extends UploadFileProgress {
  readonly key: string
}

export interface UploadRowProps {
  readonly item: UploadRowItem
  readonly onRemove: (key: string) => void
  readonly onRetryComplete?: (item: UploadRowItem) => void
}

function UploadProgressBar({ percent }: { readonly percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  const styleVar = { "--progress-pct": `${String(clamped)}%` } as CSSProperties
  return (
    <div
      role="progressbar"
      aria-label={SOURCES_STRINGS.upload.progressLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped}
      className="h-2 w-full overflow-hidden rounded-pill bg-canvas-sunk"
    >
      <div className="h-full rounded-pill bg-accent [width:var(--progress-pct)]" style={styleVar} />
    </div>
  )
}

function phaseCaption(item: UploadRowItem): string {
  if (item.phase === "hashing") return SOURCES_STRINGS.upload.hashing
  if (item.phase === "uploading") return `${SOURCES_STRINGS.upload.uploading} ${String(item.percent ?? 0)}%`
  if (item.phase === "completing") return SOURCES_STRINGS.upload.completing
  if (item.phase === "completed") return SOURCES_STRINGS.upload.completed
  return ""
}

function DuplicateUploadRow({ item, onRemove }: Pick<UploadRowProps, "item" | "onRemove">) {
  const href = item.duplicateOfDocumentId
    ? `/sources?doc=${encodeURIComponent(item.duplicateOfDocumentId)}`
    : "/sources"
  return (
    <li
      data-testid="upload-row"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-hairline bg-surface px-4 py-3 text-sm"
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 truncate font-medium text-ink">{item.filename}</p>
        <p className="m-0 mt-0.5 text-muted">{SOURCES_STRINGS.upload.duplicate}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={href}
          className="inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-accent-ink hover:bg-accent-soft"
        >
          {SOURCES_STRINGS.upload.openExisting}
        </a>
        <button
          type="button"
          onClick={() => { onRemove(item.key) }}
          className="inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-2.5 text-sm text-ink hover:bg-surface-2"
        >
          {SOURCES_STRINGS.upload.remove}
        </button>
      </div>
    </li>
  )
}

function ErrorUploadRow({ item, onRemove, onRetryComplete }: UploadRowProps) {
  const canRetryComplete = Boolean(item.uploadId && item.idempotencyKey && onRetryComplete)
  const showOuterRemove = !item.problem || canRetryComplete

  return (
    <li data-testid="upload-row" className="rounded-lg border border-hairline bg-surface px-4 py-3 text-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="truncate font-medium text-ink">{item.filename}</span>
        {showOuterRemove ? (
          <button
            type="button"
            onClick={() => { onRemove(item.key) }}
            className="inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-surface-2"
          >
            {SOURCES_STRINGS.upload.remove}
          </button>
        ) : null}
      </div>
      {item.problem ? (
        <ProblemMessage
          problem={item.problem}
          context={{ fileName: item.filename }}
          blocking
          className="[&_button]:text-ink"
          onAction={
            canRetryComplete
              ? () => { onRetryComplete?.(item) }
              : () => { onRemove(item.key) }
          }
        />
      ) : (
        <p role="alert" className="m-0 font-medium text-bad">
          {item.errorMessage ?? SOURCES_STRINGS.upload.cryptoUnavailable}
        </p>
      )}
    </li>
  )
}

export function UploadRow({ item, onRemove, onRetryComplete }: UploadRowProps) {
  if (item.phase === "duplicate") return <DuplicateUploadRow item={item} onRemove={onRemove} />
  if (item.phase === "error") return <ErrorUploadRow item={item} onRemove={onRemove} onRetryComplete={onRetryComplete} />

  return (
    <li
      data-testid="upload-row"
      className="flex flex-col gap-2 rounded-lg border border-hairline bg-surface px-4 py-3 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 truncate font-medium text-ink">{item.filename}</span>
        <span className="tabular-nums text-muted">{phaseCaption(item)}</span>
      </div>
      {item.phase === "uploading" ? <UploadProgressBar percent={item.percent ?? 0} /> : null}
      {item.estimate ? (
        <p className="m-0 tabular-nums text-xs text-muted">{formatEstimate(item.estimate)}</p>
      ) : null}
    </li>
  )
}
