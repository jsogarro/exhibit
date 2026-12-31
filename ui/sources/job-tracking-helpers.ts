import type { SseEvent } from "../api/sse"
import type { DocumentSummary } from "../documents/api"
import { TERMINAL_JOB_EVENTS, TERMINAL_JOB_STATES } from "../sse"
import type { JobSummaryView } from "./api"
import type { ReadingProgressLike } from "./status-line"

export interface LiveDocumentState {
  readonly progress?: ReadingProgressLike
  readonly skippedPages?: readonly number[]
  readonly displayOverride?: "ready" | "failed"
}

export interface JobBinding {
  readonly documentId: string
  readonly jobId: string
  readonly active: boolean
  readonly warningJobId?: string
}

export interface ActiveSlot {
  readonly controller: AbortController
  readonly release: () => void
  readonly jobId: string
}

export interface PollSlot {
  readonly timer: ReturnType<typeof setInterval>
  readonly jobId: string
}

export interface TrackingRefs {
  readonly streams: Map<string, ActiveSlot>
  readonly polls: Map<string, PollSlot>
  readonly replayed: Set<string>
  readonly lastEventIds: Map<string, string>
  readonly maxDone: Map<string, number>
}

export function createTrackingRefs(): TrackingRefs {
  return {
    streams: new Map<string, ActiveSlot>(),
    polls: new Map<string, PollSlot>(),
    replayed: new Set<string>(),
    lastEventIds: new Map<string, string>(),
    maxDone: new Map<string, number>(),
  }
}

export function stopStreamSlot(refs: TrackingRefs, docId: string): void {
  const slot = refs.streams.get(docId)
  if (!slot) return
  refs.streams.delete(docId)
  slot.controller.abort()
  slot.release()
}

export function stopPollSlot(refs: TrackingRefs, docId: string): void {
  const slot = refs.polls.get(docId)
  if (!slot) return
  refs.polls.delete(docId)
  clearInterval(slot.timer)
}

export function pruneInactiveSlots(refs: TrackingRefs, activeDocIds: ReadonlySet<string>): void {
  for (const docId of Array.from(refs.streams.keys())) {
    if (!activeDocIds.has(docId)) stopStreamSlot(refs, docId)
  }
  for (const docId of Array.from(refs.polls.keys())) {
    if (!activeDocIds.has(docId)) stopPollSlot(refs, docId)
  }
}

export function extractJobDocumentId(job: JobSummaryView): string | null {
  if (!job.progress || typeof job.progress !== "object") return null
  const docId = (job.progress as { readonly documentId?: unknown }).documentId
  return typeof docId === "string" && docId.length > 0 ? docId : null
}

function readErrorMessage(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined
  const msg = (error as { readonly message?: unknown }).message
  return typeof msg === "string" && msg.trim().length > 0 ? msg.trim() : undefined
}

export function extractJobFailureDetail(
  recentJobs: readonly JobSummaryView[],
  docId: string,
): string | undefined {
  const failed = recentJobs.find(
    (job) => (job.state === "failed" || job.state === "dead") && extractJobDocumentId(job) === docId,
  )
  return failed ? readErrorMessage(failed.error) : undefined
}

function mergeClientJobBinding(params: {
  readonly byDoc: Map<string, JobBinding>
  readonly jobsById: ReadonlyMap<string, JobSummaryView>
  readonly docId: string
  readonly jobId: string
}): void {
  const { byDoc, jobsById, docId, jobId } = params
  const existing = byDoc.get(docId)
  if (existing?.active && existing.jobId !== jobId) return
  const known = jobsById.get(jobId)
  if (known && TERMINAL_JOB_STATES.has(known.state)) {
    if (!existing) byDoc.set(docId, { documentId: docId, jobId, active: false })
    return
  }
  byDoc.set(docId, { documentId: docId, jobId, active: true })
}

const WARNING_SOURCE_JOB_TYPES = new Set([
  "ingest.extract_version",
  "ingest.extract_pages",
  "sources.fixture_stream",
])

export function buildJobBindings(
  documents: readonly DocumentSummary[],
  recentJobs: readonly JobSummaryView[],
  clientJobByDoc: Readonly<Record<string, string>>,
): readonly JobBinding[] {
  const jobsById = new Map(recentJobs.map((j) => [j.id, j]))
  const byDoc = new Map<string, JobBinding>()
  const warningJobByDoc = new Map<string, string>()
  for (const job of recentJobs) {
    const docId = extractJobDocumentId(job)
    if (!docId) continue
    if (WARNING_SOURCE_JOB_TYPES.has(job.type) && !warningJobByDoc.has(docId)) {
      warningJobByDoc.set(docId, job.id)
    }
    const isActive = job.state === "queued" || job.state === "leased"
    const existing = byDoc.get(docId)
    if (!existing || (!existing.active && isActive)) {
      byDoc.set(docId, { documentId: docId, jobId: job.id, active: isActive })
    }
  }
  for (const [docId, jobId] of Object.entries(clientJobByDoc)) {
    mergeClientJobBinding({ byDoc, jobsById, docId, jobId })
  }
  const results: JobBinding[] = []
  for (const doc of documents) {
    const binding = byDoc.get(doc.id)
    if (!binding) continue
    const warningJobId = warningJobByDoc.get(doc.id)
    results.push(warningJobId && warningJobId !== binding.jobId ? { ...binding, warningJobId } : binding)
  }
  return results
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
}

export function parseProgressDetail(raw: string): ReadingProgressLike | null {
  const obj = parseJsonObject(raw)
  if (!obj || typeof obj.done !== "number" || typeof obj.total !== "number" || obj.total <= 0) return null
  return { done: obj.done, total: obj.total, unit: typeof obj.unit === "string" ? obj.unit : "pages" }
}

export function parseWarningPage(raw: string): number | null {
  const obj = parseJsonObject(raw)
  if (!obj || typeof obj.page !== "number" || !Number.isInteger(obj.page) || obj.page <= 0) return null
  return obj.page
}

export function terminalEventToOverride(eventName: string): "ready" | "failed" | undefined {
  if (eventName === "job.succeeded") return "ready"
  if (eventName === "job.failed" || eventName === "job.dead") return "failed"
  return undefined
}

export function terminalJobStateToOverride(jobState: string): "ready" | "failed" | undefined {
  if (jobState === "succeeded") return "ready"
  if (jobState === "failed" || jobState === "dead") return "failed"
  return undefined
}

export function applyJobEventToState(params: {
  readonly prev: Readonly<Record<string, LiveDocumentState | undefined>>
  readonly docId: string
  readonly event: SseEvent
  readonly monotonicDone?: number
  readonly progress?: ReadingProgressLike
  readonly warningPage?: number
}): Readonly<Record<string, LiveDocumentState | undefined>> {
  const { prev, docId, event, monotonicDone, progress, warningPage } = params
  const current = prev[docId]
  if (event.event === "job.progress" && progress && monotonicDone !== undefined) {
    return { ...prev, [docId]: { ...current, progress: { ...progress, done: monotonicDone } } }
  }
  if (event.event === "job.warning" && warningPage !== undefined) {
    const existing = current?.skippedPages ?? []
    if (existing.includes(warningPage)) return prev
    return { ...prev, [docId]: { ...current, skippedPages: [...existing, warningPage].toSorted((a, b) => a - b) } }
  }
  if (TERMINAL_JOB_EVENTS.has(event.event)) {
    return { ...prev, [docId]: { ...current, displayOverride: terminalEventToOverride(event.event) } }
  }
  return prev
}
