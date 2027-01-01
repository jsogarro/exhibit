import type { WorkspaceScope } from "../core/application/ports/catalog"
import type { JobEventInput, JobQueue, JobRow } from "../core/application/ports/jobs"
import type { Services } from "../core/compose"
import { type HandlerRegistry, jobAttemptOwner } from "./handlers"

export interface WorkerQueueLike extends JobQueue {
  release?(id: JobRow["id"], workerId: string, attempt: number): Promise<boolean>
  emitEvent?(scope: WorkspaceScope, id: JobRow["id"], input: JobEventInput): Promise<unknown>
}

export interface WorkerJobLoopOptions {
  readonly workerId: string
  readonly queue: WorkerQueueLike
  readonly registry: HandlerRegistry
  readonly services?: Services
  readonly concurrency?: number
  readonly leaseMs?: number
  readonly pollIntervalMs?: number
  readonly heartbeatIntervalMs?: number
  readonly reapIntervalMs?: number
}

export interface WorkerJobLoop {
  start(): void
  stop(graceMs?: number): Promise<void>
  tickOnce(): Promise<boolean>
  runningCount(): number
}

interface RunningJob {
  readonly job: JobRow
  readonly controller: AbortController
  readonly done: Promise<void>
  finished: boolean
}

const UNATTACHED_MSG = "Services not attached"
const NOOP_SERVICES: Services = {
  firstStart: () => Promise.reject(new Error(UNATTACHED_MSG)),
  retention: { sweep: () => Promise.reject(new Error(UNATTACHED_MSG)) },
  blobsGc: { run: () => Promise.reject(new Error(UNATTACHED_MSG)) },
  health: () => Promise.reject(new Error(UNATTACHED_MSG)),
  local: { getPrincipalView: () => Promise.reject(new Error(UNATTACHED_MSG)) },
  jobs: {
    list: () => Promise.reject(new Error(UNATTACHED_MSG)),
    get: () => Promise.reject(new Error(UNATTACHED_MSG)),
    cancel: () => Promise.reject(new Error(UNATTACHED_MSG)),
    events: () => Promise.reject(new Error(UNATTACHED_MSG)),
  },
}

const NON_RETRYABLE_CODES = new Set([
  "policy",
  "capability_unavailable",
  "stale_recording",
  "illegal_version_transition",
])

function classifyError(err: unknown): {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly retryAfterMs?: number
} {
  if (!(err instanceof Error)) return { code: "job_error", message: String(err), retryable: true }
  const rec = err as unknown as { readonly code?: string; readonly retryable?: boolean; readonly retryAfterMs?: number }
  const code = typeof rec.code === "string" ? rec.code : "job_error"
  const retryable = typeof rec.retryable === "boolean" ? rec.retryable : !NON_RETRYABLE_CODES.has(code)
  return {
    code,
    message: err.message,
    retryable,
    retryAfterMs: typeof rec.retryAfterMs === "number" ? rec.retryAfterMs : undefined,
  }
}

function isCanceledOutcome(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as { readonly status?: unknown }).status === "canceled"
}

function isLeaseLostOutcome(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as { readonly status?: unknown }).status === "lease_lost"
}

async function emitBestEffort(params: {
  readonly queue: WorkerQueueLike
  readonly scope: WorkspaceScope
  readonly jobId: JobRow["id"]
  readonly event: JobEventInput
}): Promise<void> {
  if (!params.queue.emitEvent) return
  try {
    await params.queue.emitEvent(params.scope, params.jobId, params.event)
  } catch {
    // Best-effort job event emission must not break job completion
  }
}

const TERMINAL_INGEST_JOB_TYPES = new Set([
  "ingest.extract_version",
  "ingest.extract_pages",
  "ingest.publish_version",
])

async function notifyTerminalExtractFailure(
  services: Services,
  job: JobRow,
  payload: unknown,
): Promise<void> {
  if (!TERMINAL_INGEST_JOB_TYPES.has(job.type) || !payload || typeof payload !== "object") return
  const p = payload as { readonly documentVersionId?: string; readonly inboxItemId?: string | null }
  if (typeof p.documentVersionId !== "string") return
  const markFailed = services.stage1?.markExtractFailed
  if (!markFailed) return
  try {
    await markFailed({
      workspaceId: job.workspaceId,
      documentVersionId: p.documentVersionId as Parameters<typeof markFailed>[0]["documentVersionId"],
      inboxItemId: (typeof p.inboxItemId === "string" ? p.inboxItemId : null) as Parameters<typeof markFailed>[0]["inboxItemId"],
    })
  } catch {
    // Best-effort version state sync after terminal job failure.
  }
}

async function executeJob(params: {
  readonly job: JobRow
  readonly controller: AbortController
  readonly options: WorkerJobLoopOptions
  readonly services: Services
}): Promise<void> {
  const { job, controller, options, services } = params
  const handler = options.registry.get(job.type)
  const scope: WorkspaceScope = { workspaceId: job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: job.id }
  if (!handler) {
    const err = {
      code: "unknown_job_type",
      message: `No handler registered for job type "${job.type}"`,
      retryable: false,
    }
    await options.queue.fail(job.id, options.workerId, job.attempts, err)
    await emitBestEffort({ queue: options.queue, scope, jobId: job.id, event: { stage: "job.failed", detail: { jobId: job.id, code: err.code, message: err.message } } })
    return
  }

  const payload = JSON.parse(job.payloadJson) as unknown

  try {
    const result = await handler(
      {
        job,
        attempt: job.attempts,
        workerId: options.workerId,
        leaseOwner: jobAttemptOwner(job.id, job.attempts),
        signal: controller.signal,
        emit: async (event) => { if (options.queue.emitEvent) await options.queue.emitEvent(scope, job.id, event) },
        services,
      },
      payload,
    )
    if (!controller.signal.aborted && !isLeaseLostOutcome(result)) {
      const completed = await options.queue.complete(job.id, options.workerId, job.attempts, result)
      if (completed) {
        const stage = isCanceledOutcome(result) ? "job.canceled" : "job.succeeded"
        await emitBestEffort({ queue: options.queue, scope, jobId: job.id, event: { stage, detail: { jobId: job.id } } })
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      const classified = classifyError(err)
      const outcome = await options.queue.fail(job.id, options.workerId, job.attempts, classified)
      if (outcome === "failed" || outcome === "dead") {
        await notifyTerminalExtractFailure(services, job, payload)
        const stage = outcome === "dead" ? "job.dead" : "job.failed"
        await emitBestEffort({
          queue: options.queue,
          scope,
          jobId: job.id,
          event: { stage, detail: { jobId: job.id, code: classified.code, message: classified.message } },
        })
      }
    }
  }
}

async function drainRunningJobs(params: {
  readonly running: Map<string, RunningJob>
  readonly queue: WorkerQueueLike
  readonly workerId: string
  readonly graceMs: number
}): Promise<void> {
  const { running, queue, workerId, graceMs } = params
  const active = Array.from(running.values())
  if (active.length === 0) return

  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const allDone = Promise.allSettled(active.map((r) => r.done)).then(() => "done" as const)
  const timeout = new Promise<"timeout">((resolve) => { graceTimer = setTimeout(() => { resolve("timeout") }, graceMs) })
  const outcome = await Promise.race([allDone, timeout])
  if (graceTimer !== undefined) clearTimeout(graceTimer)
  if (outcome !== "timeout") return

  const stillRunning = Array.from(running.values())
  for (const entry of stillRunning) entry.controller.abort()
  await Promise.allSettled(stillRunning.map((r) => r.done))
  if (!queue.release) return
  for (const entry of stillRunning) await queue.release(entry.job.id, workerId, entry.job.attempts)
}

async function fillLoopSlots(params: {
  readonly isStopping: () => boolean
  readonly running: Map<string, RunningJob>
  readonly options: WorkerJobLoopOptions
  readonly services: Services
  readonly concurrency: number
  readonly leaseMs: number
}): Promise<boolean> {
  const { isStopping, running, options, services, concurrency, leaseMs } = params
  const types = options.registry.types()
  if (isStopping() || types.length === 0) return false
  let claimedAny = false
  while (running.size < concurrency) {
    if (isStopping()) break
    const job = await options.queue.claim(options.workerId, types, leaseMs)
    if (!job) break
    claimedAny = true
    const controller = new AbortController()
    const entry: RunningJob = { job, controller, finished: false, done: Promise.resolve() }
    const done = executeJob({ job, controller, options, services }).finally(() => {
      entry.finished = true
      running.delete(job.id)
    })
    running.set(job.id, { ...entry, done })
  }
  return claimedAny
}

async function heartbeatRunning(
  running: Map<string, RunningJob>,
  queue: WorkerQueueLike,
  workerId: string,
): Promise<void> {
  for (const entry of Array.from(running.values())) {
    if (entry.finished) continue
    const status = await queue.heartbeat(entry.job.id, workerId, entry.job.attempts)
    if (status === "lost") entry.controller.abort()
  }
}

export function createWorkerJobLoop(options: WorkerJobLoopOptions): WorkerJobLoop {
  const concurrency = options.concurrency ?? 2
  const leaseMs = options.leaseMs ?? 60_000
  const services = options.services ?? NOOP_SERVICES
  const running = new Map<string, RunningJob>()
  const state = { stopping: false, started: false }
  const timers: { poll: ReturnType<typeof setInterval> | null; hb: ReturnType<typeof setInterval> | null; reap: ReturnType<typeof setInterval> | null } = {
    poll: null, hb: null, reap: null,
  }
  const fill = () => fillLoopSlots({ isStopping: () => state.stopping, running, options, services, concurrency, leaseMs })

  return {
    start() {
      if (state.started) return
      state.started = true
      state.stopping = false
      void options.queue
        .reapExpired()
        .then(() => services.conversations?.repairStranded())
        .then(() => fill(), () => fill())
      timers.poll = setInterval(() => { void fill() }, options.pollIntervalMs ?? 100)
      timers.hb = setInterval(() => { void heartbeatRunning(running, options.queue, options.workerId) }, options.heartbeatIntervalMs ?? 10_000)
      timers.reap = setInterval(() => { if (!state.stopping) void options.queue.reapExpired() }, options.reapIntervalMs ?? 15_000)
    },
    async tickOnce() {
      const claimed = await fill()
      if (running.size > 0) await Promise.all(Array.from(running.values()).map((r) => r.done))
      return claimed
    },
    runningCount: () => running.size,
    async stop(graceMs = 25_000) {
      state.stopping = true
      if (timers.poll) { clearInterval(timers.poll); timers.poll = null }
      if (timers.reap) { clearInterval(timers.reap); timers.reap = null }
      await drainRunningJobs({ running, queue: options.queue, workerId: options.workerId, graceMs })
      if (timers.hb) { clearInterval(timers.hb); timers.hb = null }
      state.started = false
    },
  }
}
