import { SOURCES_STRINGS } from "../strings/sources"

export const ALL_DISPLAY_STATES = [
  "awaiting_start",
  "queued",
  "reading",
  "needs_review",
  "searchable",
  "ready",
  "ready_with_skips",
  "failed",
  "rejected",
] as const

export type DisplayState = (typeof ALL_DISPLAY_STATES)[number]

export type StatusTone = "neutral" | "ok" | "warn" | "bad"

export interface DocumentEstimateLike {
  readonly pages: number
  readonly calls?: number
  readonly modelCalls?: number
  readonly costMicrosLow: number
  readonly costMicrosHigh: number
}

export interface ReadingProgressLike {
  readonly done: number
  readonly total: number
  readonly unit?: string
}

export interface StatusAction {
  readonly kind: "start" | "reapprove" | "retry" | "reread" | "retry_page"
  readonly label: string
  readonly page?: number
}

export interface StatusLineInput {
  readonly displayState: string
  readonly estimate?: DocumentEstimateLike | null
  readonly progress?: ReadingProgressLike | null
  readonly skippedPages?: readonly number[]
  readonly failureDetail?: string
}

export interface StatusLineView {
  readonly state: DisplayState
  readonly label: string
  readonly detail?: string
  readonly tone: StatusTone
  readonly action?: StatusAction
  readonly progress?: { readonly done: number; readonly total: number; readonly percent: number }
  readonly skippedPages?: readonly number[]
}

const KNOWN_STATES = new Set<string>(ALL_DISPLAY_STATES)

export function formatUsdFromMicros(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`
}

export function formatEstimate(estimate: DocumentEstimateLike): string {
  const calls = estimate.calls ?? estimate.modelCalls ?? estimate.pages
  const low = formatUsdFromMicros(estimate.costMicrosLow)
  const high = formatUsdFromMicros(estimate.costMicrosHigh)
  const cost = low === high ? low : `${low}–${high}`
  const pageWord = estimate.pages === 1 ? "page" : "pages"
  const callWord = calls === 1 ? "model call" : "model calls"
  return `${String(estimate.pages)} ${pageWord} · about ${String(calls)} ${callWord} · ${cost}`
}

function normalizeDisplayState(raw: string): DisplayState {
  return KNOWN_STATES.has(raw) ? (raw as DisplayState) : "queued"
}

function mapReadingState(progress?: ReadingProgressLike | null): StatusLineView {
  if (!progress || progress.total <= 0) {
    return { state: "reading", label: SOURCES_STRINGS.status.reading, tone: "neutral" }
  }
  const done = Math.max(0, Math.min(progress.total, Math.floor(progress.done)))
  const percent = Math.round((done / progress.total) * 100)
  const unit = progress.unit ?? "pages"
  return {
    state: "reading",
    label: SOURCES_STRINGS.status.reading,
    detail: `${String(done)} of ${String(progress.total)} ${unit}`,
    tone: "neutral",
    progress: { done, total: progress.total, percent },
  }
}

function mapReadyWithSkips(skippedPages?: readonly number[]): StatusLineView {
  const pages = skippedPages ? Array.from(new Set(skippedPages)).toSorted((a, b) => a - b) : []
  if (pages.length > 0) {
    const firstPage = pages[0]
    return {
      state: "ready_with_skips",
      label: SOURCES_STRINGS.status.readyWithSkips,
      detail: `Page ${String(firstPage)} ${SOURCES_STRINGS.status.pageSkippedSuffix}`,
      tone: "neutral",
      skippedPages: pages,
      action: {
        kind: "retry_page",
        label: `${SOURCES_STRINGS.status.retryPagePrefix} ${String(firstPage)}`,
        page: firstPage,
      },
    }
  }
  return {
    state: "ready_with_skips",
    label: SOURCES_STRINGS.status.readyWithSkips,
    tone: "neutral",
    action: { kind: "reread", label: SOURCES_STRINGS.status.rereadAction },
  }
}

export function mapDisplayState(input: StatusLineInput): StatusLineView {
  const state = normalizeDisplayState(input.displayState)
  switch (state) {
    case "awaiting_start":
      return {
        state,
        label: SOURCES_STRINGS.status.awaitingStart,
        detail: input.estimate ? formatEstimate(input.estimate) : undefined,
        tone: "neutral",
        action: { kind: "start", label: SOURCES_STRINGS.status.startAction },
      }
    case "queued":
      return { state, label: SOURCES_STRINGS.status.queued, tone: "neutral" }
    case "reading":
      return mapReadingState(input.progress)
    case "needs_review":
      return {
        state,
        label: SOURCES_STRINGS.status.needsReview,
        detail: input.estimate ? formatEstimate(input.estimate) : undefined,
        tone: "warn",
        action: { kind: "reapprove", label: SOURCES_STRINGS.status.approveAndContinue },
      }
    case "searchable":
      return { state, label: SOURCES_STRINGS.status.searchable, tone: "neutral" }
    case "ready":
      return { state, label: SOURCES_STRINGS.status.ready, tone: "ok" }
    case "ready_with_skips":
      return mapReadyWithSkips(input.skippedPages)
    case "failed":
      return {
        state,
        label: SOURCES_STRINGS.status.failed,
        detail: input.failureDetail,
        tone: "bad",
        action: { kind: "retry", label: SOURCES_STRINGS.status.retryAction },
      }
    case "rejected":
      return { state, label: SOURCES_STRINGS.status.rejected, tone: "bad" }
  }
}
