"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { ApiClientError, type ApiClient, type ParsedProblem } from "../api/client"
import type { DocumentSummary } from "../documents/api"
import { useToast } from "../primitives/Toast"
import { CHAT_STRINGS } from "../strings/chat"
import { deleteConversation, listConversations, stopConversation } from "./api"
import { needsDestinationAck } from "./format"
import { executeTurnSubmit, type PendingTurnSubmit } from "./pendingSubmit"
import { openPinnedItemCitation } from "./resolveItemCitation"
import type {
  ChatCapabilities,
  ChatItemRef,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  ExhibitCard,
  ReleasedSpanRef,
} from "./types"
import { openVersionedLightbox, writeThreadUrl } from "./useChatUrl"

interface SavedPageScroll {
  readonly x: number
  readonly y: number
  readonly opener: HTMLElement | null
}

export function upsertSummary(
  list: readonly ConversationSummary[],
  summary: ConversationSummary,
): readonly ConversationSummary[] {
  return [summary, ...list.filter((c) => c.id !== summary.id)]
}

export interface ViewerStateDeps {
  readonly client: ApiClient
  readonly activeThread: ConversationDetail | null
  readonly activeThreadIdRef: React.RefObject<string | null>
  readonly threadSeqRef: React.RefObject<number>
}

function useAbortOnThreadChange(activeThreadId: string | null, onCancel: () => void): void {
  const prevThreadIdRef = useRef(activeThreadId)
  useEffect(() => {
    if (prevThreadIdRef.current !== activeThreadId) {
      prevThreadIdRef.current = activeThreadId
      onCancel()
    }
    return () => { onCancel() }
  }, [activeThreadId, onCancel])
}

export function useViewerState(deps: ViewerStateDeps) {
  const toast = useToast()
  const [viewerSpan, setViewerSpan] = useState<ReleasedSpanRef | null>(null)
  const scrollRef = useRef<SavedPageScroll | null>(null)
  const itemOpenSeqRef = useRef(0)
  const itemOpenAbortRef = useRef<AbortController | null>(null)

  const cancelPendingItemOpen = useCallback(() => {
    itemOpenAbortRef.current?.abort()
    itemOpenAbortRef.current = null
    itemOpenSeqRef.current += 1
  }, [])

  useAbortOnThreadChange(deps.activeThread?.id ?? null, cancelPendingItemOpen)

  const openSpanCitation = useCallback((span: ReleasedSpanRef, trigger: HTMLElement | null) => {
    cancelPendingItemOpen()
    scrollRef.current = {
      x: typeof window === "undefined" ? 0 : window.scrollX,
      y: typeof window === "undefined" ? 0 : window.scrollY,
      opener: trigger,
    }
    setViewerSpan(span)
  }, [cancelPendingItemOpen])

  const closeSpanCitation = useCallback(() => {
    const saved = scrollRef.current
    scrollRef.current = null
    setViewerSpan(null)
    queueMicrotask(() => {
      if (saved?.opener?.isConnected) saved.opener.focus({ preventScroll: true })
      if (saved && typeof window !== "undefined" && typeof window.scrollTo === "function") {
        window.scrollTo(saved.x, saved.y)
      }
    })
  }, [])

  const openItemCitation = useCallback((ref: ChatItemRef, trigger: HTMLElement | null) => {
    cancelPendingItemOpen()
    openPinnedItemCitation({
      ref, trigger, client: deps.client, activeThread: deps.activeThread,
      itemOpenSeqRef, activeThreadIdRef: deps.activeThreadIdRef, threadSeqRef: deps.threadSeqRef,
      onStartAbort: (controller) => { itemOpenAbortRef.current = controller },
      onUnavailable: () => { toast.show(CHAT_STRINGS.turns.citationUnavailable) },
    })
  }, [cancelPendingItemOpen, deps.activeThread, deps.activeThreadIdRef, deps.client, deps.threadSeqRef, toast])

  const openExhibit = useCallback((card: ExhibitCard, view: "crop" | "page", trigger: HTMLElement | null) => {
    cancelPendingItemOpen()
    openVersionedLightbox({ itemId: card.itemId, itemVersionId: card.itemVersionId, view, trigger })
  }, [cancelPendingItemOpen])

  return { viewerSpan, openSpanCitation, closeSpanCitation, openItemCitation, openExhibit }
}

export interface ChatActionDeps {
  readonly client: ApiClient
  readonly capabilities: ChatCapabilities | null
  readonly ackedFingerprint: string | null
  readonly publishedDocs: readonly DocumentSummary[]
  readonly selectedDocIds: readonly string[]
  readonly activeThread: ConversationDetail | null
  readonly activeTurn: ConversationTurn | null
  readonly activeThreadIdRef: React.RefObject<string | null>
  readonly draft: string
  readonly setDraft: (next: string) => void
  readonly setProblem: (problem: ParsedProblem | null) => void
  readonly setConversations: React.Dispatch<React.SetStateAction<readonly ConversationSummary[]>>
  readonly loadThread: (id: string, mode: "push" | "replace" | "none") => Promise<ConversationDetail | null>
  readonly clearActiveThread: () => void
  readonly refreshCapabilities: () => Promise<void>
}

export function useChatSendAction(deps: ChatActionDeps) {
  const [sending, setSending] = useState(false)
  const pendingRef = useRef<PendingTurnSubmit | null>(null)
  const sendQuestion = useCallback(
    async (opts: { readonly questionText?: string; readonly retryOfTurnId?: string } = {}) => {
      const text = (opts.questionText ?? deps.draft).trim()
      const blocked =
        !text || sending || !deps.capabilities?.ready ||
        needsDestinationAck(deps.capabilities, deps.ackedFingerprint) || Boolean(deps.activeTurn)
      if (blocked || (deps.activeThread && deps.activeThread.scopeStatus !== "valid")) return
      setSending(true)
      deps.setProblem(null)
      try {
        await executeTurnSubmit({
          client: deps.client,
          text,
          retryOfTurnId: opts.retryOfTurnId,
          activeThread: deps.activeThread,
          publishedDocs: deps.publishedDocs,
          selectedDocIds: deps.selectedDocIds,
          fingerprint: deps.capabilities.disclosure.destinationFingerprint,
          currentPending: pendingRef.current,
          setPending: (next) => { pendingRef.current = next },
          onCreated: (c) => { deps.setConversations((prev) => upsertSummary(prev, c)) },
          setDraft: deps.setDraft,
          setProblem: deps.setProblem,
          loadThread: deps.loadThread,
          refreshCapabilities: deps.refreshCapabilities,
        })
      } finally {
        setSending(false)
      }
    },
    [deps, sending],
  )
  return { sending, sendQuestion }
}

export function useChatThreadActions(deps: ChatActionDeps) {
  const toast = useToast()
  const [stopping, setStopping] = useState(false)
  const stopActiveTurn = useCallback(async () => {
    if (!deps.activeThread || stopping) return
    setStopping(true)
    try {
      await stopConversation(deps.activeThread.id, deps.client)
      toast.announce(CHAT_STRINGS.progress.canceled)
      await deps.loadThread(deps.activeThread.id, "none")
      void deps.refreshCapabilities()
    } catch (err) {
      if (err instanceof ApiClientError) deps.setProblem(err)
    } finally { setStopping(false) }
  }, [deps, stopping, toast])

  const deleteThreadById = useCallback(async (id: string) => {
    try {
      await deleteConversation(id, deps.client)
      deps.setConversations((prev) => prev.filter((c) => c.id !== id))
      if (deps.activeThreadIdRef.current === id) {
        deps.clearActiveThread()
        writeThreadUrl(null, "replace")
      }
      toast.show("Conversation deleted.")
    } catch (err) {
      if (err instanceof ApiClientError) deps.setProblem(err)
    }
  }, [deps, toast])

  return { stopping, stopActiveTurn, deleteThreadById }
}

export function useConversationPagination(params: {
  readonly client: ApiClient
  readonly setConversations: React.Dispatch<React.SetStateAction<readonly ConversationSummary[]>>
  readonly setProblem: (problem: ParsedProblem | null) => void
}) {
  const [cursor, setCursor] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)

  const loadMoreConversations = useCallback(async () => {
    if (!hasMore || !cursor || loadingMore) return
    setLoadingMore(true)
    try {
      const next = await listConversations({ limit: 24, cursor }, params.client)
      params.setConversations((prev) => {
        const seen = new Set(prev.map((c) => c.id))
        return [...prev, ...next.data.filter((c) => !seen.has(c.id))]
      })
      setCursor(next.page.nextCursor)
      setHasMore(next.page.hasMore)
    } catch (err) {
      if (err instanceof ApiClientError) params.setProblem(err)
    } finally { setLoadingMore(false) }
  }, [cursor, hasMore, loadingMore, params])

  return { setCursor, hasMore, setHasMore, loadingMore, loadMoreConversations }
}
