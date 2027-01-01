"use client"

import { useId, useMemo, useState } from "react"

import type { DocumentSummary } from "../documents/api"
import { CHAT_STRINGS } from "../strings/chat"

export interface ChatSourcePickerProps {
  readonly documents: readonly DocumentSummary[]
  readonly selectedDocIds: readonly string[]
  readonly onToggleDoc: (docId: string) => void
  readonly onConfirm?: () => void
  readonly confirmLabel?: string
}

function SourcePickerRow(props: {
  readonly doc: DocumentSummary
  readonly checked: boolean
  readonly onToggle: () => void
}) {
  const { doc, checked, onToggle } = props
  const title = doc.title ?? doc.locator
  const meta = [doc.publisherName, doc.editionLabel ?? doc.editionPeriod].filter(Boolean).join(" · ")
  return (
    <li className="px-3.5 py-2.5">
      <label className="flex cursor-pointer items-start gap-3">
        <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center">
          <input
            type="checkbox"
            checked={checked}
            onChange={onToggle}
            className="h-6 w-6 cursor-pointer rounded-sm border border-control-border accent-accent"
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium text-ink">{title}</span>
          {meta ? <span className="block text-xs text-muted">{meta}</span> : null}
        </span>
      </label>
    </li>
  )
}

export function ChatSourcePicker(props: ChatSourcePickerProps) {
  const { documents, selectedDocIds, onToggleDoc, onConfirm, confirmLabel } = props
  const filterId = useId()
  const [filter, setFilter] = useState("")
  const selectedSet = useMemo(() => new Set(selectedDocIds), [selectedDocIds])

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return documents
    return documents.filter((doc) => {
      const hay = `${doc.title ?? ""} ${doc.locator} ${doc.publisherName ?? ""} ${doc.editionLabel ?? ""}`.toLowerCase()
      return hay.includes(q)
    })
  }, [documents, filter])

  if (documents.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-lg border border-hairline bg-surface p-5 shadow-sh-1">
        <p className="m-0 text-sm text-muted">{CHAT_STRINGS.sources.emptyLibrary}</p>
        <a
          href="/sources"
          className="chat-pressable inline-flex min-h-[34px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover"
        >
          {CHAT_STRINGS.sources.addPdfs}
        </a>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-sm text-muted">{CHAT_STRINGS.sources.pickerPrompt}</p>
      <div className="flex flex-col gap-1">
        <label htmlFor={filterId} className="sr-only">{CHAT_STRINGS.sources.filterLabel}</label>
        <input
          id={filterId}
          type="search"
          value={filter}
          onChange={(e) => { setFilter(e.target.value) }}
          placeholder={CHAT_STRINGS.sources.filterPlaceholder}
          className="min-h-[36px] w-full rounded border border-control-border bg-surface px-3 text-sm text-ink placeholder:text-faint"
        />
      </div>

      <ul
        aria-label={CHAT_STRINGS.sources.heading}
        className="m-0 flex max-h-72 list-none flex-col divide-y divide-hairline overflow-y-auto rounded-lg border border-hairline bg-surface p-0"
      >
        {filtered.map((doc) => (
          <SourcePickerRow
            key={doc.id}
            doc={doc}
            checked={selectedSet.has(doc.id)}
            onToggle={() => { onToggleDoc(doc.id) }}
          />
        ))}
      </ul>

      {onConfirm ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-xs tabular-nums text-muted">
            {selectedDocIds.length === 0 ? CHAT_STRINGS.sources.selectAtLeastOne : `${String(selectedDocIds.length)} selected`}
          </span>
          <button
            type="button"
            disabled={selectedDocIds.length === 0}
            onClick={onConfirm}
            className="chat-pressable inline-flex min-h-[36px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {confirmLabel ?? CHAT_STRINGS.sources.startNewWithSelected}
          </button>
        </div>
      ) : null}
    </div>
  )
}
