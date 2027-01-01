"use client"

import { useId, useState } from "react"

import { Dialog } from "../primitives/Dialog"
import { CHAT_STRINGS } from "../strings/chat"
import { formatMicrosUsd } from "./format"
import type { ConversationSummary } from "./types"

export interface ChatSidebarProps {
  readonly conversations: readonly ConversationSummary[]
  readonly activeThreadId: string | null
  readonly hasMore: boolean
  readonly loadingMore: boolean
  readonly drawerOpen: boolean
  readonly onCloseDrawer: () => void
  readonly onNewChat: () => void
  readonly onSelectThread: (id: string) => void
  readonly onDeleteThread: (id: string) => void
  readonly onLoadMore: () => void
}

function threadLabel(conv: ConversationSummary): string {
  if (conv.title) return conv.title
  const first = conv.sources[0]
  return first?.title ?? first?.locator ?? `Chat (${String(conv.sources.length)} PDFs)`
}

function HistoryItemRow(props: {
  readonly conv: ConversationSummary
  readonly selected: boolean
  readonly confirming: boolean
  readonly onSelect: () => void
  readonly onAskDelete: () => void
  readonly onConfirmDelete: () => void
  readonly onCancelDelete: () => void
}) {
  const { conv, selected, confirming } = props
  const label = threadLabel(conv)
  const titleId = useId()
  return (
    <li
      data-testid="chat-history-item"
      data-conversation-id={conv.id}
      className={`rounded-lg border p-2 ${
        selected ? "border-accent bg-accent-soft/50 shadow-sh-1" : "border-hairline bg-surface hover:bg-surface-2"
      }`}
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={props.onSelect}
        className="flex min-h-[36px] w-full flex-col items-start gap-0.5 rounded border-0 bg-transparent px-1 py-0.5 text-left text-ink"
      >
        <span id={titleId} className="line-clamp-2 break-words text-sm font-medium">{label}</span>
        <span className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums text-muted">
          <span>{conv.sources.length} PDF{conv.sources.length === 1 ? "" : "s"}</span>
          <span>· {conv.turnCount} turn{conv.turnCount === 1 ? "" : "s"}</span>
          {conv.totalSettledCostMicros > 0 ? <span>· {formatMicrosUsd(conv.totalSettledCostMicros)}</span> : null}
          {conv.activeTurnId ? (
            <span className="rounded-pill bg-accent-soft px-1.5 text-accent-ink">{CHAT_STRINGS.sidebar.activeBadge}</span>
          ) : null}
          {conv.scopeStatus === "stale" ? (
            <span className="rounded-pill bg-warn-soft px-1.5 text-warn">{CHAT_STRINGS.sidebar.staleBadge}</span>
          ) : null}
        </span>
      </button>

      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        {confirming ? (
          <>
            <button
              type="button"
              aria-describedby={titleId}
              onClick={props.onConfirmDelete}
              className="inline-flex min-h-[28px] items-center rounded border border-bad bg-bad-soft px-2 text-xs font-medium text-bad"
            >
              {CHAT_STRINGS.sidebar.confirmDelete}
            </button>
            <button
              type="button"
              aria-describedby={titleId}
              onClick={props.onCancelDelete}
              className="inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-2 text-xs font-medium text-ink"
            >
              {CHAT_STRINGS.sidebar.cancelDelete}
            </button>
          </>
        ) : (
          <button
            type="button"
            aria-label="Delete conversation"
            aria-describedby={titleId}
            onClick={props.onAskDelete}
            className="inline-flex min-h-[28px] items-center rounded border border-transparent px-2 text-xs font-medium text-muted hover:border-hairline-strong hover:text-bad"
          >
            {CHAT_STRINGS.sidebar.deleteThread}
          </button>
        )}
      </div>
    </li>
  )
}

function SidebarList(props: Omit<ChatSidebarProps, "drawerOpen" | "onCloseDrawer"> & { readonly onAfterPick?: () => void }) {
  const [confirmId, setConfirmId] = useState<string | null>(null)

  return (
    <div className="flex h-full flex-col gap-3">
      <button
        type="button"
        onClick={() => {
          props.onNewChat()
          props.onAfterPick?.()
        }}
        className="chat-pressable inline-flex min-h-[38px] w-full items-center justify-center rounded bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent-hover"
      >
        {CHAT_STRINGS.sidebar.newChat}
      </button>

      {props.conversations.length === 0 ? (
        <p className="m-0 rounded-lg border border-hairline bg-surface-2 px-3 py-4 text-xs text-muted">
          {CHAT_STRINGS.sidebar.empty}
        </p>
      ) : (
        <nav aria-label={CHAT_STRINGS.sidebar.heading} className="flex flex-col gap-1.5">
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {props.conversations.map((conv) => (
              <HistoryItemRow
                key={conv.id}
                conv={conv}
                selected={conv.id === props.activeThreadId}
                confirming={confirmId === conv.id}
                onSelect={() => {
                  props.onSelectThread(conv.id)
                  props.onAfterPick?.()
                }}
                onAskDelete={() => { setConfirmId(conv.id) }}
                onConfirmDelete={() => {
                  setConfirmId(null)
                  props.onDeleteThread(conv.id)
                }}
                onCancelDelete={() => { setConfirmId(null) }}
              />
            ))}
          </ul>
          {props.hasMore ? (
            <button
              type="button"
              disabled={props.loadingMore}
              onClick={props.onLoadMore}
              className="inline-flex min-h-[34px] w-full items-center justify-center rounded border border-control-border bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
            >
              {props.loadingMore ? "Loading…" : "Load more conversations"}
            </button>
          ) : null}
        </nav>
      )}

      <p className="m-0 mt-auto border-t border-hairline pt-2.5 text-xs text-muted">
        {CHAT_STRINGS.sidebar.retentionNotice}
      </p>
    </div>
  )
}

export function ChatSidebar(props: ChatSidebarProps) {
  return (
    <>
      <aside
        aria-label={CHAT_STRINGS.sidebar.heading}
        className="hidden w-[272px] shrink-0 flex-col rounded-lg border border-hairline bg-surface p-3.5 shadow-sh-1 md:flex"
      >
        <SidebarList {...props} />
      </aside>
      <Dialog
        open={props.drawerOpen}
        onClose={props.onCloseDrawer}
        title={CHAT_STRINGS.sidebar.heading}
        testId="chat-history-drawer"
      >
        <SidebarList {...props} onAfterPick={props.onCloseDrawer} />
      </Dialog>
    </>
  )
}
