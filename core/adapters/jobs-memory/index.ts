import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { WorkspaceScope } from "../../application/ports/catalog"
import type {
  JobError,
  JobEvent,
  JobQueue,
  JobResult,
  JobRow,
  NewJob,
} from "../../application/ports/jobs"

export interface MemoryJobQueueOptions {
  readonly clock: Clock
  readonly idGen: IdGen
}

interface MemoryQueueState {
  readonly clock: Clock
  readonly idGen: IdGen
  readonly jobsById: Map<Id<"job">, JobRow>
  readonly dedupIndex: Map<string, Id<"job">>
  readonly eventsByJob: Map<Id<"job">, JobEvent[]>
}

function dedupKey(workspaceId: Id<"ws">, type: string, idempotencyKey: string): string {
  return `${workspaceId}\0${type}\0${idempotencyKey}`
}

function compareClaimOrder(a: JobRow, b: JobRow): number {
  if (b.priority !== a.priority) {
    return b.priority - a.priority
  }
  if (a.runAfter !== b.runAfter) {
    return a.runAfter < b.runAfter ? -1 : 1
  }
  return a.id < b.id ? -1 : 1
}

function enqueueRow(
  state: MemoryQueueState,
  scope: WorkspaceScope,
  input: NewJob,
): { readonly job: JobRow; readonly created: boolean } {
  const k = dedupKey(scope.workspaceId, input.type, input.idempotencyKey)
  const existingId = state.dedupIndex.get(k)
  const existing = existingId ? state.jobsById.get(existingId) : undefined
  if (existing) {
    return { job: existing, created: false }
  }

  const nowIso = state.clock.now().toISOString()
  const id = state.idGen.next("job")
  const row: JobRow = {
    workspaceId: scope.workspaceId,
    id,
    type: input.type,
    state: "queued",
    priority: input.priority ?? 0,
    runAfter: input.runAfter ?? nowIso,
    attempts: 0,
    maxAttempts: input.maxAttempts ?? 5,
    idempotencyKey: input.idempotencyKey,
    payloadJson: input.payloadJson,
    resultJson: null,
    errorJson: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    heartbeatAt: null,
    cancelRequestedAt: null,
    parentJobId: input.parentJobId ?? null,
    budgetMicros: input.budgetMicros ?? null,
    spentMicros: 0,
    actorJson: input.actorJson ?? null,
    progressJson: input.progressJson ?? null,
    createdAt: nowIso,
    updatedAt: nowIso,
    finishedAt: null,
  }
  state.jobsById.set(id, row)
  state.dedupIndex.set(k, id)
  return { job: row, created: true }
}

function claimRow(
  state: MemoryQueueState,
  params: { readonly workerId: string; readonly types: readonly string[]; readonly leaseMs: number },
): JobRow | null {
  const nowMs = state.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const typeSet = new Set(params.types)

  const eligible = Array.from(state.jobsById.values())
    .filter((j) => j.state === "queued" && typeSet.has(j.type) && j.runAfter <= nowIso)
    .toSorted(compareClaimOrder)

  const target = eligible.at(0)
  if (!target) {
    return null
  }
  const updated: JobRow = {
    ...target,
    state: "leased",
    leaseOwner: params.workerId,
    leaseExpiresAt: new Date(nowMs + params.leaseMs).toISOString(),
    heartbeatAt: nowIso,
    attempts: target.attempts + 1,
    updatedAt: nowIso,
  }
  state.jobsById.set(updated.id, updated)
  return updated
}

function isOwnedLease(job: JobRow | undefined, workerId: string, attempt: number): job is JobRow {
  return job?.state === "leased" && job.leaseOwner === workerId && job.attempts === attempt
}

function failRow(
  state: MemoryQueueState,
  params: {
    readonly id: Id<"job">
    readonly workerId: string
    readonly attempt: number
    readonly error: JobError
  },
): "retry" | "dead" | "failed" {
  const job = state.jobsById.get(params.id)
  if (!isOwnedLease(job, params.workerId, params.attempt)) {
    return "failed"
  }
  const nowMs = state.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const errorJson = JSON.stringify(params.error)
  if (!params.error.retryable || job.attempts >= job.maxAttempts) {
    const terminal = params.error.retryable ? "dead" : "failed"
    state.jobsById.set(params.id, {
      ...job,
      state: terminal,
      errorJson,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: nowIso,
      finishedAt: nowIso,
    })
    return terminal
  }
  const delayMs = params.error.retryAfterMs ?? 30_000
  state.jobsById.set(params.id, {
    ...job,
    state: "queued",
    errorJson,
    runAfter: new Date(nowMs + delayMs).toISOString(),
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: nowIso,
  })
  return "retry"
}

function reapExpiredRows(state: MemoryQueueState): number {
  const nowIso = state.clock.now().toISOString()
  let reaped = 0
  for (const job of state.jobsById.values()) {
    if (job.state === "leased" && job.leaseExpiresAt !== null && job.leaseExpiresAt <= nowIso) {
      const nextState = job.attempts >= job.maxAttempts ? "dead" : "queued"
      state.jobsById.set(job.id, {
        ...job,
        state: nextState,
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: nowIso,
        finishedAt: nextState === "dead" ? nowIso : null,
      })
      reaped += 1
    }
  }
  return reaped
}

function heartbeatRow(
  state: MemoryQueueState,
  params: { readonly id: Id<"job">; readonly workerId: string; readonly attempt: number },
): "ok" | "lost" {
  const job = state.jobsById.get(params.id)
  if (!isOwnedLease(job, params.workerId, params.attempt)) {
    return "lost"
  }
  const nowIso = state.clock.now().toISOString()
  state.jobsById.set(params.id, { ...job, heartbeatAt: nowIso, updatedAt: nowIso })
  return "ok"
}

function completeRow(
  state: MemoryQueueState,
  params: {
    readonly id: Id<"job">
    readonly workerId: string
    readonly attempt: number
    readonly result: JobResult
  },
): boolean {
  const job = state.jobsById.get(params.id)
  if (!isOwnedLease(job, params.workerId, params.attempt)) {
    return false
  }
  const nowIso = state.clock.now().toISOString()
  state.jobsById.set(params.id, {
    ...job,
    state: "succeeded",
    resultJson: JSON.stringify(params.result ?? null),
    leaseOwner: null,
    leaseExpiresAt: null,
    updatedAt: nowIso,
    finishedAt: nowIso,
  })
  return true
}

export function createMemoryJobQueue(options: MemoryJobQueueOptions): JobQueue {
  const state: MemoryQueueState = {
    clock: options.clock,
    idGen: options.idGen,
    jobsById: new Map(),
    dedupIndex: new Map(),
    eventsByJob: new Map(),
  }

  return {
    enqueue: (scope, input) => Promise.resolve(enqueueRow(state, scope, input)),
    claim: (workerId, types, leaseMs) =>
      Promise.resolve(claimRow(state, { workerId, types, leaseMs })),
    heartbeat: (id, workerId, attempt) =>
      Promise.resolve(heartbeatRow(state, { id, workerId, attempt })),
    complete(...args: Parameters<JobQueue["complete"]>) {
      const [id, workerId, attempt, result] = args
      return Promise.resolve(completeRow(state, { id, workerId, attempt, result }))
    },
    fail(...args: Parameters<JobQueue["fail"]>) {
      const [id, workerId, attempt, error] = args
      return Promise.resolve(failRow(state, { id, workerId, attempt, error }))
    },
    events: (id, afterSeq) =>
      Promise.resolve((state.eventsByJob.get(id) ?? []).filter((e) => e.seq > afterSeq)),
    reapExpired: () => Promise.resolve(reapExpiredRows(state)),
  }
}
