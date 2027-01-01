"use client"

import type { DocumentSummary } from "../documents/api"
import { CHAT_STRINGS } from "../strings/chat"
import { ChatSourcePicker } from "./ChatSourcePicker"
import type { ConversationDetail } from "./types"

export interface ChatSourceBarProps {
  readonly activeThread: ConversationDetail | null
  readonly publishedDocs: readonly DocumentSummary[]
  readonly selectedDocs: readonly DocumentSummary[]
  readonly selectedDocIds: readonly string[]
  readonly onToggleDoc: (docId: string) => void
  readonly onOpenChangeSources: () => void
}

function ActiveSourceChips({ thread }: { readonly thread: ConversationDetail }) {
  return (
    <>
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {thread.sources.map((src) => (
          <li
            key={`${src.documentId}-${src.documentVersionId}`}
            data-testid="chat-pinned-source-chip"
            className={`inline-flex items-center gap-1.5 rounded-pill border px-2.5 py-1 text-xs font-medium ${
              src.status === "valid"
                ? "border-hairline-strong bg-surface-2 text-ink"
                : "border-warn bg-warn-soft text-warn"
            }`}
          >
            <span>{src.title ?? src.locator ?? src.documentId}</span>
            <span className="tabular-nums text-muted">v{src.versionNo}</span>
            {src.status === "valid" ? null : <span>({src.status})</span>}
          </li>
        ))}
      </ul>
      <p className="m-0 text-xs text-muted">{CHAT_STRINGS.sources.pinnedNotice}</p>
    </>
  )
}

function PendingSourceChips(props: {
  readonly selectedDocs: readonly DocumentSummary[]
  readonly onToggleDoc: (docId: string) => void
}) {
  return (
    <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
      {props.selectedDocs.map((doc) => {
        const title = doc.title ?? doc.locator
        return (
          <li
            key={doc.id}
            data-testid="chat-selected-source-chip"
            className="inline-flex items-center gap-1 rounded-pill border border-accent bg-accent-soft px-2.5 py-0.5 text-xs font-medium text-accent-ink"
          >
            <span>{title}</span>
            <button
              type="button"
              aria-label={CHAT_STRINGS.sources.removeChip(title)}
              onClick={() => { props.onToggleDoc(doc.id) }}
              className="inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded-pill border-0 bg-transparent text-xs font-semibold text-accent-ink hover:bg-surface"
            >
              ×
            </button>
          </li>
        )
      })}
    </ul>
  )
}

export function ChatSourceBar(props: ChatSourceBarProps) {
  let body = (
    <ChatSourcePicker
      documents={props.publishedDocs}
      selectedDocIds={props.selectedDocIds}
      onToggleDoc={props.onToggleDoc}
    />
  )
  if (props.activeThread) {
    body = <ActiveSourceChips thread={props.activeThread} />
  } else if (props.selectedDocs.length > 0) {
    body = <PendingSourceChips selectedDocs={props.selectedDocs} onToggleDoc={props.onToggleDoc} />
  }

  return (
    <section
      aria-label={CHAT_STRINGS.sources.heading}
      className="flex flex-col gap-2 rounded-lg border border-hairline bg-surface p-3.5 shadow-sh-1"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted">
          {CHAT_STRINGS.sources.heading}
        </span>
        <button
          type="button"
          onClick={props.onOpenChangeSources}
          className="chat-pressable inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-surface-2"
        >
          {CHAT_STRINGS.sources.changeSources}
        </button>
      </div>
      {body}
    </section>
  )
}
