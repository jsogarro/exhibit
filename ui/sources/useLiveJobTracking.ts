"use client"

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"

import { openSseStream, type SseEvent } from "../api/sse"
import type { DocumentSummary } from "../documents/api"
import { useToast, type ToastContextValue } from "../primitives/Toast"
import {
  openResilientJobStream,
  sharedConnectionBudget,
  TERMINAL_JOB_EVENTS,
  TERMINAL_JOB_STATES,
} from "../sse"
import { fetchJob } from "./api"
import {
  applyJobEventToState,
  createTrackingRefs,
  extractJobDocumentId,
  parseProgressDetail,
  parseWarningPage,
  pruneInactiveSlots,
  stopPollSlot,
  stopStreamSlot,
  terminalJobStateToOverride,
  type JobBinding,
  type LiveDocumentState,
  type TrackingRefs,
} from "./job-tracking-helpers"

export { extractJobDocumentId, type JobBinding, type LiveDocumentState }

const POLL_INTERVAL_MS = 5_000

interface EventPayload {
  readonly docId: string
  readonly title: string
  readonly jobId: string
  readonly ev: SseEvent
}

type LiveStateSetter = Dispatch<SetStateAction<Readonly<Record<string, LiveDocumentState | undefined>>>>

function startPollingSlot(params: {
  readonly refs: TrackingRefs
  readonly docId: string
  readonly jobId: string
  readonly onTerminal: (docId: string, state: string) => void
}): void {
  const { refs, docId, jobId, onTerminal } = params
  if (refs.polls.get(docId)?.jobId === jobId) return
  stopPollSlot(refs, docId)
  const timer = setInterval(() => {
    void fetchJob(jobId).then(
      (job) => {
        if (!TERMINAL_JOB_STATES.has(job.state)) return
        stopPollSlot(refs, docId)
        onTerminal(docId, job.state)
      },
      () => { /* Transient poll error; retry next tick */ },
    )
  }, POLL_INTERVAL_MS)
  refs.polls.set(docId, { timer, jobId })
}

function startBindingStream(params: {
  readonly refs: TrackingRefs
  readonly binding: JobBinding
  readonly index: number
  readonly title: string
  readonly onEvent: (payload: EventPayload) => void
  readonly onPollFallback: (docId: string, jobId: string) => void
  readonly onPollTerminal: (docId: string, state: string) => void
}): void {
  const { refs, binding, index, title, onEvent, onPollFallback, onPollTerminal } = params
  const { documentId, jobId } = binding
  const current = refs.streams.get(documentId)
  if (current?.jobId === jobId) return
  if (current) stopStreamSlot(refs, documentId)

  const controller = new AbortController()
  const lease = sharedConnectionBudget.acquireStream(`job:${documentId}:${jobId}`, {
    lastVisibleAt: Date.now() + (1000 - index),
    onPreempt: () => {
      refs.streams.delete(documentId)
      controller.abort()
      onPollFallback(documentId, jobId)
    },
  })
  if (!lease.acquired) {
    onPollFallback(documentId, jobId)
    return
  }

  stopPollSlot(refs, documentId)
  refs.streams.set(documentId, { controller, release: lease.release, jobId })
  let sawTerminalEvent = false
  void openResilientJobStream({
    jobId,
    initialLastEventId: refs.lastEventIds.get(jobId),
    signal: controller.signal,
    onEvent: (ev) => {
      if (TERMINAL_JOB_EVENTS.has(ev.event)) sawTerminalEvent = true
      onEvent({ docId: documentId, title, jobId, ev })
    },
    onFallbackToPoll: () => {
      stopStreamSlot(refs, documentId)
      onPollFallback(documentId, jobId)
    },
  })
    .then(async (res) => {
      if (controller.signal.aborted) return
      if (res.reason === "max_reconnects") {
        onPollFallback(documentId, jobId)
        return
      }
      if (res.reason === "terminal" && !sawTerminalEvent) {
        const job = await fetchJob(jobId).catch(() => null)
        if (job && TERMINAL_JOB_STATES.has(job.state)) onPollTerminal(documentId, job.state)
      }
    })
    .finally(() => {
      if (refs.streams.get(documentId)?.controller === controller) {
        refs.streams.delete(documentId)
        lease.release()
      }
    })
}

function processIncomingEvent(params: {
  readonly refs: TrackingRefs
  readonly payload: EventPayload
  readonly toast: ToastContextValue
  readonly setLiveByDoc: LiveStateSetter
  readonly onFinished: () => void
}): void {
  const { refs, payload, toast, setLiveByDoc, onFinished } = params
  const { docId, title, jobId, ev } = payload
  if (ev.id !== undefined) refs.lastEventIds.set(jobId, ev.id)
  const progress = ev.event === "job.progress" ? (parseProgressDetail(ev.data) ?? undefined) : undefined
  const warningPage = ev.event === "job.warning" ? (parseWarningPage(ev.data) ?? undefined) : undefined
  let monotonicDone: number | undefined
  if (progress) {
    monotonicDone = Math.max(refs.maxDone.get(jobId) ?? 0, progress.done)
    refs.maxDone.set(jobId, monotonicDone)
    toast.announceProgress({
      key: jobId,
      done: monotonicDone,
      total: progress.total,
      text: `${title}: ${String(monotonicDone)} of ${String(progress.total)} ${progress.unit ?? "pages"}`,
    })
  }
  setLiveByDoc((prev) => applyJobEventToState({ prev, docId, event: ev, monotonicDone, progress, warningPage }))
  if (TERMINAL_JOB_EVENTS.has(ev.event)) onFinished()
}

function syncJobSlots(params: {
  readonly refs: TrackingRefs
  readonly documents: readonly DocumentSummary[]
  readonly bindings: readonly JobBinding[]
  readonly onEvent: (payload: EventPayload) => void
  readonly onPollTerminal: (docId: string, state: string) => void
}): () => void {
  const { refs, documents, bindings, onEvent, onPollTerminal } = params
  const docTitles = new Map(documents.map((d) => [d.id, d.title ?? d.locator]))
  const docStates = new Map(documents.map((d) => [d.id, d.displayState]))
  const activeBindings = bindings.filter((b) => b.active)
  pruneInactiveSlots(refs, new Set(activeBindings.map((b) => b.documentId)))

  let cancelled = false
  const startAllActive = (): void => {
    if (cancelled) return
    activeBindings.forEach((binding, index) => {
      startBindingStream({
        refs,
        binding,
        index,
        title: docTitles.get(binding.documentId) ?? binding.documentId,
        onEvent,
        onPollFallback: (docId, jobId) => { startPollingSlot({ refs, docId, jobId, onTerminal: onPollTerminal }) },
        onPollTerminal,
      })
    })
  }

  const pendingReplays = bindings
    .filter((b) => !b.active && docStates.get(b.documentId) === "ready_with_skips")
    .map((b) => ({ documentId: b.documentId, replayJobId: b.warningJobId ?? b.jobId }))
    .filter((b) => !refs.replayed.has(b.replayJobId))
  if (pendingReplays.length === 0) {
    startAllActive()
  } else {
    for (const b of pendingReplays) refs.replayed.add(b.replayJobId)
    void Promise.allSettled(
      pendingReplays.map((binding) =>
        openSseStream(`/v1/jobs/${encodeURIComponent(binding.replayJobId)}/events`, {
          onEvent: (ev) => {
            if (ev.event === "job.warning") {
              onEvent({ docId: binding.documentId, title: docTitles.get(binding.documentId) ?? binding.documentId, jobId: binding.replayJobId, ev })
            }
          },
        }),
      ),
    ).finally(startAllActive)
  }
  return () => { cancelled = true }
}

export function useLiveJobTracking(params: {
  readonly documents: readonly DocumentSummary[]
  readonly bindings: readonly JobBinding[]
  readonly onJobFinished: () => void
}): Readonly<Record<string, LiveDocumentState | undefined>> {
  const { documents, bindings, onJobFinished } = params
  const toast = useToast()
  const [liveByDoc, setLiveByDoc] = useState<Readonly<Record<string, LiveDocumentState | undefined>>>({})
  const onFinishedRef = useRef(onJobFinished)
  const toastRef = useRef(toast)
  const refsHolder = useRef<TrackingRefs | null>(null)

  useEffect(() => {
    onFinishedRef.current = onJobFinished
    toastRef.current = toast
  }, [onJobFinished, toast])

  useEffect(() => {
    refsHolder.current ??= createTrackingRefs()
    const refs = refsHolder.current
    return syncJobSlots({
      refs,
      documents,
      bindings,
      onEvent: (payload) => {
        processIncomingEvent({ refs, payload, toast: toastRef.current, setLiveByDoc, onFinished: () => { onFinishedRef.current() } })
      },
      onPollTerminal: (docId, state) => {
        setLiveByDoc((prev) => ({ ...prev, [docId]: { ...prev[docId], displayOverride: terminalJobStateToOverride(state) } }))
        onFinishedRef.current()
      },
    })
  }, [documents, bindings])

  useEffect(() => () => {
    const refs = refsHolder.current
    if (!refs) return
    for (const slot of refs.streams.values()) {
      slot.controller.abort()
      slot.release()
    }
    refs.streams.clear()
    for (const slot of refs.polls.values()) clearInterval(slot.timer)
    refs.polls.clear()
  }, [])

  return liveByDoc
}
