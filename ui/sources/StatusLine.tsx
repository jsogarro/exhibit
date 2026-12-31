"use client"

import { useId, useState, type CSSProperties } from "react"

import { SOURCES_STRINGS } from "../strings/sources"
import {
  mapDisplayState,
  type DocumentEstimateLike,
  type ReadingProgressLike,
  type StatusAction,
  type StatusTone,
} from "./status-line"

export interface StatusLineProps {
  readonly displayState: string
  readonly estimate?: DocumentEstimateLike | null
  readonly progress?: ReadingProgressLike | null
  readonly skippedPages?: readonly number[]
  readonly failureDetail?: string
  readonly busy?: boolean
  readonly onStart?: () => void
  readonly onCancelAwaiting?: () => void
  readonly onReapprove?: (budgetMicros: number) => void
  readonly onRetry?: () => void
  readonly onRetryPage?: (page: number) => void
  readonly onReread?: () => void
}

function toneTextClass(tone: StatusTone): string {
  if (tone === "ok") return "text-ok"
  if (tone === "warn") return "text-warn"
  if (tone === "bad") return "text-bad"
  return "text-ink-2"
}

function toneDotClass(tone: StatusTone): string {
  if (tone === "ok") return "bg-ok"
  if (tone === "warn") return "bg-warn"
  if (tone === "bad") return "bg-bad"
  return "bg-muted"
}

function ReapproveControls({
  initialMicros,
  busy,
  onReapprove,
}: {
  readonly initialMicros: number
  readonly busy: boolean
  readonly onReapprove: (budgetMicros: number) => void
}) {
  const inputId = useId()
  const [dollars, setDollars] = useState(() => (initialMicros / 1_000_000).toFixed(2))
  const parsed = Number.parseFloat(dollars)
  const validMicros = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 1_000_000) : 0

  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={inputId} className="text-xs font-medium text-ink">
        {SOURCES_STRINGS.status.budgetLabel}
      </label>
      <input
        id={inputId}
        type="number"
        min="0.01"
        step="0.01"
        value={dollars}
        disabled={busy}
        onChange={(e) => { setDollars(e.target.value) }}
        className="min-h-[30px] w-24 rounded border border-control-border bg-surface px-2 text-sm tabular-nums text-ink"
      />
      <button
        type="button"
        disabled={busy || validMicros <= 0}
        aria-busy={busy || undefined}
        onClick={() => { if (validMicros > 0) onReapprove(validMicros) }}
        className="inline-flex min-h-[30px] items-center rounded bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
      >
        {SOURCES_STRINGS.status.approveAndContinue}
      </button>
    </div>
  )
}

function StatusActionArea({
  action,
  estimate,
  busy,
  onStart,
  onCancelAwaiting,
  onReapprove,
  onRetry,
  onRetryPage,
  onReread,
}: {
  readonly action?: StatusAction
  readonly estimate?: DocumentEstimateLike | null
  readonly busy: boolean
  readonly onStart?: () => void
  readonly onCancelAwaiting?: () => void
  readonly onReapprove?: (budgetMicros: number) => void
  readonly onRetry?: () => void
  readonly onRetryPage?: (page: number) => void
  readonly onReread?: () => void
}) {
  if (!action) return null
  if (action.kind === "reapprove" && onReapprove) {
    return <ReapproveControls initialMicros={estimate?.costMicrosHigh ?? 2_000_000} busy={busy} onReapprove={onReapprove} />
  }

  const handleClick = (): void => {
    if (action.kind === "start") onStart?.()
    else if (action.kind === "retry") onRetry?.()
    else if (action.kind === "reread") onReread?.()
    else if (action.kind === "retry_page" && action.page !== undefined) onRetryPage?.(action.page)
  }

  const primary = action.kind === "start"
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={handleClick}
        className={
          primary
            ? "inline-flex min-h-[30px] items-center rounded bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
            : "inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
        }
      >
        {action.label}
      </button>
      {primary && onCancelAwaiting ? (
        <button
          type="button"
          disabled={busy}
          onClick={onCancelAwaiting}
          className="inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
        >
          {SOURCES_STRINGS.documents.cancel}
        </button>
      ) : null}
    </div>
  )
}

export function StatusLine({
  displayState,
  estimate,
  progress,
  skippedPages,
  failureDetail,
  busy = false,
  onStart,
  onCancelAwaiting,
  onReapprove,
  onRetry,
  onRetryPage,
  onReread,
}: StatusLineProps) {
  const view = mapDisplayState({ displayState, estimate, progress, skippedPages, failureDetail })
  const barStyle = view.progress
    ? ({ "--progress-pct": `${String(view.progress.percent)}%` } as CSSProperties)
    : undefined

  return (
    <div data-testid={`status-line-${view.state}`} className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm">
        <span className="inline-flex items-start gap-2">
          <span
            aria-hidden="true"
            className={`mt-[6px] inline-block h-2 w-2 shrink-0 rounded-pill ${toneDotClass(view.tone)}`}
          />
          <span
            data-status-state={view.state}
            data-status-tone={view.tone}
            className={`font-medium ${toneTextClass(view.tone)}`}
          >
            {view.label}
          </span>
        </span>
        {view.detail ? <span className="tabular-nums text-muted">· {view.detail}</span> : null}
      </div>

      {view.progress ? (
        <div
          role="progressbar"
          aria-label={SOURCES_STRINGS.status.progressLabel}
          aria-valuemin={0}
          aria-valuemax={view.progress.total}
          aria-valuenow={view.progress.done}
          className="h-1.5 w-full max-w-xs overflow-hidden rounded-pill bg-canvas-sunk"
        >
          <div className="h-full rounded-pill bg-accent [width:var(--progress-pct)]" style={barStyle} />
        </div>
      ) : null}

      <StatusActionArea
        action={view.action}
        estimate={estimate}
        busy={busy}
        onStart={onStart}
        onCancelAwaiting={onCancelAwaiting}
        onReapprove={onReapprove}
        onRetry={onRetry}
        onRetryPage={onRetryPage}
        onReread={onReread}
      />
    </div>
  )
}
