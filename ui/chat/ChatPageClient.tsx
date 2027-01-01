"use client"

import { useRef, useState } from "react"

import type { ApiClient } from "../api/client"
import { Dialog } from "../primitives/Dialog"
import { ProblemMessage } from "../problems/ProblemMessage"
import { CHAT_STRINGS } from "../strings/chat"
import { ChatCapabilityBar } from "./ChatCapabilityBar"
import { ChatComposer } from "./ChatComposer"
import { ChatPageViewer } from "./ChatPageViewer"
import { ChatSidebar } from "./ChatSidebar"
import { ChatSourceBar } from "./ChatSourceBar"
import { ChatSourcePicker } from "./ChatSourcePicker"
import { ChatTurnView } from "./ChatTurnView"
import { needsDestinationAck } from "./format"
import { useChatController } from "./useChatController"
import "./chat.css"

export interface ChatPageClientProps {
  readonly client?: ApiClient
  readonly fetchImpl?: typeof fetch
}

function ChatHeader(props: {
  readonly conversationCount: number
  readonly onOpenDrawer: () => void
  readonly onNewChat: () => void
}) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <h1 id="chat-heading" tabIndex={-1} className="m-0 text-xl font-semibold text-ink focus:outline-none">
          {CHAT_STRINGS.heading}
        </h1>
        <p className="m-0 text-sm text-muted">{CHAT_STRINGS.subtitle}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 md:hidden">
        <button
          type="button"
          onClick={props.onOpenDrawer}
          className="chat-pressable inline-flex min-h-[36px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
        >
          {CHAT_STRINGS.sidebar.openDrawer} ({props.conversationCount})
        </button>
        <button
          type="button"
          onClick={props.onNewChat}
          className="chat-pressable inline-flex min-h-[36px] items-center rounded bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent-hover"
        >
          {CHAT_STRINGS.sidebar.newChat}
        </button>
      </div>
    </header>
  )
}

function StaleScopeBanner({ onReselect }: { readonly onReselect: () => void }) {
  return (
    <section
      data-testid="chat-stale-scope-banner"
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn bg-warn-soft px-4 py-3 text-sm text-ink"
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 font-semibold">{CHAT_STRINGS.sources.staleHeading}</p>
        <p className="m-0 mt-0.5 text-ink-2">{CHAT_STRINGS.sources.staleBody}</p>
      </div>
      <button
        type="button"
        onClick={onReselect}
        className="chat-pressable inline-flex min-h-[34px] shrink-0 items-center rounded bg-accent px-3.5 text-sm font-medium text-on-accent hover:bg-accent-hover"
      >
        {CHAT_STRINGS.sources.reselectAction}
      </button>
    </section>
  )
}

function ChatTimeline(props: {
  readonly ctrl: ReturnType<typeof useChatController>
  readonly scopeValid: boolean
  readonly ackBlocked: boolean
  readonly composerRef: React.RefObject<HTMLTextAreaElement | null>
}) {
  const { ctrl, scopeValid, ackBlocked, composerRef } = props
  if (ctrl.loading) return <p role="status" className="m-0 text-sm text-muted">Loading conversations…</p>
  const turns = ctrl.activeThread?.turns ?? []
  if (turns.length === 0) {
    return (
      <div className="rounded-lg border border-hairline bg-surface p-5 text-sm text-muted shadow-sh-1">
        {CHAT_STRINGS.turns.emptyThread}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      {turns.map((turn) => (
        <ChatTurnView
          key={turn.id}
          turn={turn}
          client={ctrl.client}
          progressLabel={ctrl.activeTurn?.id === turn.id ? ctrl.progressLabel : null}
          scopeValid={scopeValid}
          canRetry={!ctrl.activeTurn && !ctrl.sending && Boolean(ctrl.capabilities?.ready) && !ackBlocked}
          stopping={ctrl.stopping}
          onStop={() => { void ctrl.stopActiveTurn() }}
          onRetry={(t) => { void ctrl.sendQuestion({ questionText: t.question, retryOfTurnId: t.id }) }}
          onPickClarification={(cand) => {
            ctrl.setDraft(cand)
            composerRef.current?.focus()
          }}
          onOpenSpan={ctrl.openSpanCitation}
          onOpenItem={ctrl.openItemCitation}
          onOpenExhibit={ctrl.openExhibit}
        />
      ))}
    </div>
  )
}

function SourcePickerDialog(props: {
  readonly open: boolean
  readonly docs: ReturnType<typeof useChatController>["publishedDocs"]
  readonly modalDocIds: readonly string[]
  readonly setModalDocIds: React.Dispatch<React.SetStateAction<readonly string[]>>
  readonly onClose: () => void
  readonly onConfirm: (ids: readonly string[]) => void
}) {
  return (
    <Dialog open={props.open} onClose={props.onClose} title={CHAT_STRINGS.sources.pickerTitle} testId="chat-source-picker-dialog">
      <ChatSourcePicker
        documents={props.docs}
        selectedDocIds={props.modalDocIds}
        onToggleDoc={(docId) => {
          props.setModalDocIds((prev) => (prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]))
        }}
        onConfirm={() => {
          props.onConfirm(props.modalDocIds)
          props.onClose()
        }}
      />
    </Dialog>
  )
}

export function ChatPageClient({ client, fetchImpl }: ChatPageClientProps) {
  const ctrl = useChatController({ client, fetchImpl })
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [sourceModalOpen, setSourceModalOpen] = useState(false)
  const [modalDocIds, setModalDocIds] = useState<readonly string[]>([])

  const docById = new Map(ctrl.publishedDocs.map((d) => [d.id, d]))
  const selectedDocs = ctrl.selectedDocIds.flatMap((id) => { const doc = docById.get(id); return doc ? [doc] : [] })
  const scopeValid = ctrl.activeThread ? ctrl.activeThread.scopeStatus === "valid" : true
  const hasSources = ctrl.activeThread ? ctrl.activeThread.sources.length > 0 : selectedDocs.length > 0
  const ackBlocked = needsDestinationAck(ctrl.capabilities, ctrl.ackedFingerprint)
  const canSend = Boolean(ctrl.capabilities?.ready) && !ackBlocked && hasSources && scopeValid && !ctrl.sending && !ctrl.activeTurn && ctrl.draft.trim().length > 0

  const openChangeSources = (): void => {
    const initial = ctrl.activeThread
      ? ctrl.activeThread.sources.map((s) => s.documentId).filter((id) => docById.has(id))
      : ctrl.selectedDocIds
    setModalDocIds(initial)
    setSourceModalOpen(true)
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
      <ChatHeader conversationCount={ctrl.conversations.length} onOpenDrawer={() => { setDrawerOpen(true) }} onNewChat={() => { ctrl.startNewChat() }} />

      <div className="flex min-w-0 flex-col gap-4 md:flex-row md:items-start">
        <ChatSidebar
          conversations={ctrl.conversations}
          activeThreadId={ctrl.activeThread?.id ?? null}
          hasMore={ctrl.conversationsHasMore}
          loadingMore={ctrl.loadingMore}
          drawerOpen={drawerOpen}
          onCloseDrawer={() => { setDrawerOpen(false) }}
          onNewChat={() => { ctrl.startNewChat() }}
          onSelectThread={ctrl.selectThread}
          onDeleteThread={(id) => { void ctrl.deleteThreadById(id) }}
          onLoadMore={() => { void ctrl.loadMoreConversations() }}
        />

        <section className="flex min-w-0 flex-1 flex-col gap-4">
          <ChatCapabilityBar
            capabilities={ctrl.capabilities}
            acknowledgedFingerprint={ctrl.ackedFingerprint}
            draftQuestion={ctrl.draft}
            threadSettledCostMicros={ctrl.activeThread?.totalSettledCostMicros ?? 0}
            onAcknowledgeDestination={ctrl.acknowledgeDestination}
          />
          {ctrl.problem ? <ProblemMessage problem={ctrl.problem} /> : null}
          <ChatSourceBar
            activeThread={ctrl.activeThread}
            publishedDocs={ctrl.publishedDocs}
            selectedDocs={selectedDocs}
            selectedDocIds={ctrl.selectedDocIds}
            onToggleDoc={ctrl.toggleDoc}
            onOpenChangeSources={openChangeSources}
          />
          {ctrl.activeThread && !scopeValid ? <StaleScopeBanner onReselect={openChangeSources} /> : null}
          <ChatTimeline ctrl={ctrl} scopeValid={scopeValid} ackBlocked={ackBlocked} composerRef={composerRef} />
          <ChatComposer inputRef={composerRef} draft={ctrl.draft} canSend={canSend} sending={ctrl.sending} onChange={ctrl.setDraft} onSubmit={() => { void ctrl.sendQuestion() }} />
        </section>
      </div>

      <SourcePickerDialog
        open={sourceModalOpen}
        docs={ctrl.publishedDocs}
        modalDocIds={modalDocIds}
        setModalDocIds={setModalDocIds}
        onClose={() => { setSourceModalOpen(false) }}
        onConfirm={(ids) => { ctrl.startNewChat(ids) }}
      />
      <ChatPageViewer span={ctrl.viewerSpan} client={ctrl.client} onClose={ctrl.closeSpanCitation} />
    </div>
  )
}
