"use client"

import { useEffect, type RefObject } from "react"

import type { ApiClient } from "../api/client"
import { getConversationFull } from "./api"
import { isActiveTurnState } from "./format"
import { observeAskTurn } from "./observer"
import type { ConversationDetail, ConversationTurn } from "./types"

export function findActiveTurn(detail: ConversationDetail | null): ConversationTurn | null {
  if (!detail) return null
  if (detail.activeTurnId) {
    const exact = detail.turns.find((t) => t.id === detail.activeTurnId)
    if (exact && isActiveTurnState(exact.state)) return exact
  }
  return detail.turns.toReversed().find((t) => isActiveTurnState(t.state)) ?? null
}

export interface ChatTurnObserverParams {
  readonly activeThreadId: string | null
  readonly activeTurn: ConversationTurn | null
  readonly activeThreadIdRef: RefObject<string | null>
  readonly threadSeqRef: RefObject<number>
  readonly client: ApiClient
  readonly fetchImpl?: typeof fetch
  readonly onProgress: (label: string | null) => void
  readonly onThreadUpdated: (detail: ConversationDetail, stillRunning: boolean) => void
}

export function useChatTurnObserver(params: ChatTurnObserverParams): void {
  const { activeThreadId, activeTurn, activeThreadIdRef, threadSeqRef, client, fetchImpl, onProgress, onThreadUpdated } = params
  const turnId = activeTurn?.id ?? null
  const askId = activeTurn?.askId ?? null

  useEffect(() => {
    if (!activeThreadId || !turnId || !askId) {
      onProgress(null)
      return
    }
    const controller = new AbortController()
    const observedSeq = threadSeqRef.current
    const isStale = (): boolean =>
      controller.signal.aborted || observedSeq !== threadSeqRef.current || activeThreadIdRef.current !== activeThreadId

    void observeAskTurn({
      askId,
      signal: controller.signal,
      fetchImpl,
      onProgress: (label) => { if (!isStale()) onProgress(label) },
      onRefresh: async () => {
        if (isStale()) return true
        const latest = await getConversationFull(activeThreadId, { signal: controller.signal }, client)
        if (isStale()) return true
        const stillRunning = findActiveTurn(latest) !== null
        onThreadUpdated(latest, stillRunning)
        return !stillRunning
      },
    })
    return () => { controller.abort() }
  }, [activeThreadId, turnId, askId, activeThreadIdRef, threadSeqRef, client, fetchImpl, onProgress, onThreadUpdated])
}
