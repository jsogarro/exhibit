"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { apiClient, ApiClientError, type ApiClient, type ParsedProblem } from "../api/client"
import { listLibraryDocuments, type DocumentSummary } from "../documents/api"
import { useToast } from "../primitives/Toast"
import { CHAT_STRINGS } from "../strings/chat"
import { getChatCapabilities, getConversationFull, listConversations } from "./api"
import { readAcknowledgedDestination, saveAcknowledgedDestination } from "./format"
import type { ChatCapabilities, ConversationDetail, ConversationSummary } from "./types"
import {
  upsertSummary,
  useChatSendAction,
  useChatThreadActions,
  useConversationPagination,
  useViewerState,
} from "./useChatActions"
import { findActiveTurn, useChatTurnObserver } from "./useChatObserver"
import { readChatUrl, writeThreadUrl } from "./useChatUrl"

export interface UseChatControllerOptions {
  readonly client?: ApiClient
  readonly fetchImpl?: typeof fetch
}

interface BootstrapResult {
  readonly cap: ChatCapabilities
  readonly docs: readonly DocumentSummary[]
  readonly convs: readonly ConversationSummary[]
  readonly cursor: string | null
  readonly hasMore: boolean
  readonly initialThreadId: string | null
}

function useChatBootstrap(
  client: ApiClient,
  onReady: (data: BootstrapResult) => Promise<void>,
  onError: (err: ParsedProblem) => void,
) {
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    document.title = CHAT_STRINGS.pageTitle
    const controller = new AbortController()
    const initial = readChatUrl()
    void Promise.all([
      getChatCapabilities(client, controller.signal),
      listLibraryDocuments({ trash: false }, client),
      listConversations({ limit: 24, signal: controller.signal }, client),
    ]).then(
      async ([cap, docs, convPage]) => {
        if (controller.signal.aborted) return
        const published = docs.filter((d) => d.publishedVersionId !== null && d.deletedAt === null)
        await onReady({
          cap, docs: published, convs: convPage.data,
          cursor: convPage.page.nextCursor, hasMore: convPage.page.hasMore,
          initialThreadId: initial.threadId,
        })
        if (!controller.signal.aborted) setLoading(false)
      },
      (err: unknown) => {
        if (controller.signal.aborted) return
        if (err instanceof ApiClientError) onError(err)
        setLoading(false)
      },
    )
    return () => { controller.abort() }
  }, [client, onReady, onError])
  return loading
}

function usePopStateSync(
  activeThreadIdRef: React.RefObject<string | null>,
  onLoad: (id: string) => void,
  onClear: () => void,
): void {
  useEffect(() => {
    const onPopState = (): void => {
      const { threadId } = readChatUrl()
      if (threadId === activeThreadIdRef.current) return
      if (threadId) onLoad(threadId)
      else onClear()
    }
    window.addEventListener("popstate", onPopState)
    return () => { window.removeEventListener("popstate", onPopState) }
  }, [activeThreadIdRef, onClear, onLoad])
}

function useThreadLoader(
  client: ApiClient,
  setConversations: React.Dispatch<React.SetStateAction<readonly ConversationSummary[]>>,
  setProblem: (problem: ParsedProblem | null) => void,
) {
  const [activeThread, setActiveThread] = useState<ConversationDetail | null>(null)
  const [progressLabel, setProgressLabel] = useState<string | null>(null)
  const threadSeqRef = useRef(0)
  const threadAbortRef = useRef<AbortController | null>(null)
  const activeThreadIdRef = useRef<string | null>(null)
  activeThreadIdRef.current = activeThread?.id ?? null

  const clearActiveThread = useCallback(() => {
    threadAbortRef.current?.abort()
    threadSeqRef.current += 1
    setActiveThread(null)
    setProgressLabel(null)
  }, [])

  const loadThread = useCallback(
    async (threadId: string, urlMode: "push" | "replace" | "none"): Promise<ConversationDetail | null> => {
      threadAbortRef.current?.abort()
      const controller = new AbortController()
      threadAbortRef.current = controller
      const seq = threadSeqRef.current + 1
      threadSeqRef.current = seq
      if (urlMode !== "none") writeThreadUrl(threadId, urlMode)
      try {
        const detail = await getConversationFull(threadId, { signal: controller.signal }, client)
        if (seq !== threadSeqRef.current || controller.signal.aborted) return null
        setActiveThread(detail)
        setConversations((prev) => upsertSummary(prev, detail))
        setProblem(null)
        return detail
      } catch (err) {
        if (seq === threadSeqRef.current && !controller.signal.aborted && err instanceof ApiClientError) setProblem(err)
        return null
      }
    },
    [client, setConversations, setProblem],
  )

  usePopStateSync(activeThreadIdRef, (id) => { void loadThread(id, "none") }, clearActiveThread)
  useEffect(() => () => { threadAbortRef.current?.abort() }, [])

  return { activeThread, setActiveThread, progressLabel, setProgressLabel, threadSeqRef, activeThreadIdRef, clearActiveThread, loadThread }
}

function useChatCoreState(client: ApiClient) {
  const [capabilities, setCapabilities] = useState<ChatCapabilities | null>(null)
  const [ackedFingerprint, setAckedFingerprint] = useState<string | null>(() => readAcknowledgedDestination())
  const [publishedDocs, setPublishedDocs] = useState<readonly DocumentSummary[]>([])
  const [selectedDocIds, setSelectedDocIds] = useState<readonly string[]>(() => readChatUrl().preselectedDocIds)
  const [conversations, setConversations] = useState<readonly ConversationSummary[]>([])
  const [draft, setDraft] = useState("")
  const [problem, setProblem] = useState<ParsedProblem | null>(null)

  const refreshCapabilities = useCallback(async () => {
    try { setCapabilities(await getChatCapabilities(client)) }
    catch (err) { if (err instanceof ApiClientError) setProblem(err) }
  }, [client])

  const acknowledgeDestination = useCallback((fp: string) => {
    saveAcknowledgedDestination(fp)
    setAckedFingerprint(fp)
  }, [])

  const toggleDoc = useCallback((docId: string) => {
    setSelectedDocIds((prev) => (prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]))
  }, [])

  return {
    capabilities, setCapabilities, ackedFingerprint, acknowledgeDestination,
    publishedDocs, setPublishedDocs, selectedDocIds, setSelectedDocIds, toggleDoc,
    conversations, setConversations, draft, setDraft, problem, setProblem, refreshCapabilities,
  }
}

export function useChatController(options: UseChatControllerOptions = {}) {
  const client = options.client ?? apiClient
  const toast = useToast()
  const core = useChatCoreState(client)
  const paging = useConversationPagination({ client, setConversations: core.setConversations, setProblem: core.setProblem })
  const thread = useThreadLoader(client, core.setConversations, core.setProblem)
  const viewer = useViewerState({ client, activeThread: thread.activeThread, activeThreadIdRef: thread.activeThreadIdRef, threadSeqRef: thread.threadSeqRef })
  const { setCapabilities, setPublishedDocs, setSelectedDocIds, setConversations, setProblem, refreshCapabilities } = core
  const { setCursor, setHasMore } = paging
  const { loadThread, setActiveThread, setProgressLabel, clearActiveThread } = thread

  const handleReady = useCallback(async (data: BootstrapResult) => {
    const publishedIds = new Set(data.docs.map((d) => d.id))
    setCapabilities(data.cap)
    setPublishedDocs(data.docs)
    setSelectedDocIds((prev) => prev.filter((id) => publishedIds.has(id)))
    setConversations(data.convs)
    setCursor(data.cursor)
    setHasMore(data.hasMore)
    if (data.initialThreadId) await loadThread(data.initialThreadId, "none")
  }, [loadThread, setCapabilities, setConversations, setCursor, setHasMore, setPublishedDocs, setSelectedDocIds])

  const loading = useChatBootstrap(client, handleReady, setProblem)
  const activeTurn = findActiveTurn(thread.activeThread)
  const onProgress = useCallback((label: string | null) => { setProgressLabel(label); if (label) toast.announce(label) }, [setProgressLabel, toast])
  const onUpdate = useCallback((detail: ConversationDetail, stillRunning: boolean) => {
    setActiveThread(detail)
    setConversations((prev) => upsertSummary(prev, detail))
    if (!stillRunning) { setProgressLabel(null); void refreshCapabilities() }
  }, [refreshCapabilities, setActiveThread, setConversations, setProgressLabel])

  useChatTurnObserver({
    activeThreadId: thread.activeThread?.id ?? null, activeTurn, activeThreadIdRef: thread.activeThreadIdRef,
    threadSeqRef: thread.threadSeqRef, client, fetchImpl: options.fetchImpl, onProgress, onThreadUpdated: onUpdate,
  })

  const deps = { ...core, client, activeThread: thread.activeThread, activeTurn, activeThreadIdRef: thread.activeThreadIdRef, loadThread, clearActiveThread }
  const { sending, sendQuestion } = useChatSendAction(deps)
  const { stopping, stopActiveTurn, deleteThreadById } = useChatThreadActions(deps)
  const startNewChat = useCallback((docs?: readonly string[]) => {
    clearActiveThread(); setProblem(null); if (docs) setSelectedDocIds(docs); writeThreadUrl(null, "push")
  }, [clearActiveThread, setProblem, setSelectedDocIds])
  const selectThread = useCallback((id: string) => { void loadThread(id, "push") }, [loadThread])

  return {
    ...core, ...viewer, client, conversationsHasMore: paging.hasMore, loadingMore: paging.loadingMore,
    activeThread: thread.activeThread, activeTurn, loading, sending, stopping, progressLabel: thread.progressLabel,
    startNewChat, selectThread, loadMoreConversations: paging.loadMoreConversations, sendQuestion, stopActiveTurn, deleteThreadById,
  }
}
