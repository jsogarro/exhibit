"use client"

import { LIBRARY_STRINGS } from "../strings/library"

export function LibraryChatSelectionBar(props: {
  readonly selectedIds: readonly string[]
  readonly onClear: () => void
}) {
  const { selectedIds, onClear } = props
  if (selectedIds.length === 0) return null
  return (
    <div
      data-testid="library-chat-selection-bar"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-accent bg-accent-soft px-4 py-2.5"
    >
      <span className="text-sm font-medium tabular-nums text-accent-ink">
        {selectedIds.length === 1
          ? "1 PDF selected for Chat"
          : `${String(selectedIds.length)} PDFs selected for Chat`}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <a
          href={`/chat?docs=${encodeURIComponent(selectedIds.join(","))}`}
          className="inline-flex min-h-[34px] items-center rounded bg-accent px-3.5 text-sm font-medium text-on-accent hover:bg-accent-hover"
        >
          {LIBRARY_STRINGS.chatWithSelected(selectedIds.length)}
        </a>
        <button
          type="button"
          onClick={onClear}
          className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
        >
          {LIBRARY_STRINGS.clearSelection}
        </button>
      </div>
    </div>
  )
}
