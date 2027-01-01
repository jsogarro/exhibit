import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { Principal } from "../local/principal"
import type {
  CallRecord,
  ReservationWarning,
  ReserveResult,
  ThreadBudgetConstraint,
  UsageMeter,
  UsageReservation,
} from "../ports/gateway"

export const DEFAULT_RESERVATION_TTL_MS = 5 * 60_000

export interface UsageReserveTxInput {
  readonly reservation: UsageReservation
  readonly nowIso: string
  readonly threadBudget?: ThreadBudgetConstraint
}

export interface UsageStore {
  reserveInTx(
    input: UsageReserveTxInput,
  ): Promise<
    | { readonly ok: true; readonly warnings?: readonly ReservationWarning[] }
    | {
        readonly ok: false
        readonly reason: "job_budget" | "thread_budget" | "cap"
        readonly remainingMicros: number
        readonly retryAfterSeconds?: number
      }
  >
  recordHopInTx(call: CallRecord): Promise<void>
  settleInTx(reservation: UsageReservation, call: CallRecord): Promise<void>
  releaseInTx(reservation: UsageReservation): Promise<void>
  reapExpiredInTx(nowIso: string): Promise<number>
}

export interface MemoryUsageStore extends UsageStore {
  setJobBudget(workspaceId: Id<"ws">, jobId: Id<"job">, budgetMicros: number | null): void
  getJobBudgetState(
    workspaceId: Id<"ws">,
    jobId: Id<"job">,
  ): { readonly budgetMicros: number | null; readonly spentMicros: number; readonly heldMicros: number }
  listLedger(workspaceId: Id<"ws">): readonly CallRecord[]
  listReservations(workspaceId: Id<"ws">): readonly (UsageReservation & { readonly state: "held" | "settled" | "released" })[]
}

function principalIds(principal: Principal): {
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr"> | null
  readonly apiKeyId: Id<"key"> | null
} {
  if (principal.kind === "user") {
    return { workspaceId: principal.workspaceId, userId: principal.userId, apiKeyId: null }
  }
  if (principal.kind === "apiKey") {
    return { workspaceId: principal.workspaceId, userId: principal.userId, apiKeyId: principal.keyId }
  }
  if (principal.kind === "system") {
    return { workspaceId: principal.actAs.workspaceId, userId: principal.actAs.userId, apiKeyId: null }
  }
  return { workspaceId: principal.workspaceId, userId: null, apiKeyId: null }
}

export function createUsageMeter(deps: {
  readonly store: UsageStore
  readonly clock: Clock
  readonly idGen: IdGen
  readonly reservationTtlMs?: number
}): UsageMeter {
  const ttlMs = deps.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS

  return {
    async reserve(...args: Parameters<UsageMeter["reserve"]>): Promise<ReserveResult> {
      const [principal, jobId, task, estimateMicros, options] = args
      const safeMicros = Math.max(0, Math.ceil(estimateMicros))
      const ids = principalIds(principal)
      const now = deps.clock.now()
      const nowIso = now.toISOString()
      const reservation: UsageReservation = {
        id: deps.idGen.next("rsv"),
        workspaceId: ids.workspaceId,
        jobId,
        userId: ids.userId,
        apiKeyId: ids.apiKeyId,
        task,
        micros: safeMicros,
        createdAt: nowIso,
        expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      }
      const outcome = await deps.store.reserveInTx({
        reservation,
        nowIso,
        ...(options?.threadBudget ? { threadBudget: options.threadBudget } : {}),
      })
      return outcome.ok
        ? { ok: true, reservation, ...(outcome.warnings ? { warnings: outcome.warnings } : {}) }
        : outcome
    },
    recordHop: (reservation, call) =>
      deps.store.recordHopInTx({ ...call, workspaceId: reservation.workspaceId }),
    settle: (reservation, call) => deps.store.settleInTx(reservation, call),
    release: (reservation) => deps.store.releaseInTx(reservation),
    reapExpired: () => deps.store.reapExpiredInTx(deps.clock.now().toISOString()),
  }
}

interface StoredReservation extends UsageReservation {
  state: "held" | "settled" | "released"
}

const jobKey = (ws: string, jobId: string): string => `${ws}\0${jobId}`
const rsvKey = (ws: string, id: string): string => `${ws}\0${id}`

function sumHeldForJob(params: {
  readonly reservations: ReadonlyMap<string, StoredReservation>
  readonly ws: string
  readonly jobId: string
  readonly nowIso?: string
}): number {
  let total = 0
  for (const r of params.reservations.values()) {
    const active = r.workspaceId === params.ws && r.jobId === params.jobId && r.state === "held"
    if (active && (!params.nowIso || r.expiresAt > params.nowIso)) {
      total += r.micros
    }
  }
  return total
}

function addJobSpend(
  jobs: Map<string, { budgetMicros: number | null; spentMicros: number }>,
  call: CallRecord,
): void {
  if (call.jobId !== null && call.costMicros > 0) {
    const entry = jobs.get(jobKey(call.workspaceId, call.jobId))
    if (entry) entry.spentMicros += call.costMicros
  }
}

function checkMemoryThreadBudget(
  jobs: ReadonlyMap<string, { budgetMicros: number | null; spentMicros: number }>,
  reservations: ReadonlyMap<string, StoredReservation>,
  input: UsageReserveTxInput,
): { readonly ok: false; readonly reason: "thread_budget"; readonly remainingMicros: number } | null {
  const { reservation, nowIso, threadBudget } = input
  if (!threadBudget) return null
  const jobIds = new Set<string>(threadBudget.siblingJobIds)
  if (reservation.jobId !== null) jobIds.add(reservation.jobId)
  let used = 0
  for (const jid of jobIds) {
    used += jobs.get(jobKey(reservation.workspaceId, jid))?.spentMicros ?? 0
    used += sumHeldForJob({ reservations, ws: reservation.workspaceId, jobId: jid, nowIso })
  }
  if (used + reservation.micros > threadBudget.limitMicros) {
    return { ok: false, reason: "thread_budget", remainingMicros: Math.max(0, threadBudget.limitMicros - used) }
  }
  return null
}

function reserveMemoryInTx(
  jobs: ReadonlyMap<string, { budgetMicros: number | null; spentMicros: number }>,
  reservations: Map<string, StoredReservation>,
  input: UsageReserveTxInput,
): { readonly ok: true } | { readonly ok: false; readonly reason: "job_budget" | "thread_budget"; readonly remainingMicros: number } {
  const { reservation, nowIso } = input
  if (reservation.jobId !== null) {
    const entry = jobs.get(jobKey(reservation.workspaceId, reservation.jobId))
    if (entry && entry.budgetMicros !== null) {
      const held = sumHeldForJob({ reservations, ws: reservation.workspaceId, jobId: reservation.jobId, nowIso })
      if (entry.spentMicros + held + reservation.micros > entry.budgetMicros) {
        return { ok: false, reason: "job_budget", remainingMicros: Math.max(0, entry.budgetMicros - entry.spentMicros - held) }
      }
    }
  }
  const threadDenied = checkMemoryThreadBudget(jobs, reservations, input)
  if (threadDenied) return threadDenied
  reservations.set(rsvKey(reservation.workspaceId, reservation.id), { ...reservation, state: "held" })
  return { ok: true }
}

export function createMemoryUsageStore(): MemoryUsageStore {
  const jobs = new Map<string, { budgetMicros: number | null; spentMicros: number }>()
  const reservations = new Map<string, StoredReservation>()
  const ledger: CallRecord[] = []

  return {
    setJobBudget(workspaceId, jobId, budgetMicros) {
      const k = jobKey(workspaceId, jobId)
      jobs.set(k, { budgetMicros, spentMicros: jobs.get(k)?.spentMicros ?? 0 })
    },
    getJobBudgetState(workspaceId, jobId) {
      const entry = jobs.get(jobKey(workspaceId, jobId)) ?? { budgetMicros: null, spentMicros: 0 }
      return { budgetMicros: entry.budgetMicros, spentMicros: entry.spentMicros, heldMicros: sumHeldForJob({ reservations, ws: workspaceId, jobId }) }
    },
    listLedger: (ws) => ledger.filter((r) => r.workspaceId === ws),
    listReservations: (ws) => Array.from(reservations.values()).filter((r) => r.workspaceId === ws),
    reserveInTx: (input) => Promise.resolve(reserveMemoryInTx(jobs, reservations, input)),
    recordHopInTx: (call) => { ledger.push(call); addJobSpend(jobs, call); return Promise.resolve() },
    settleInTx(reservation, call) {
      ledger.push(call)
      const stored = reservations.get(rsvKey(reservation.workspaceId, reservation.id))
      if (stored?.state === "held") stored.state = "settled"
      addJobSpend(jobs, call)
      return Promise.resolve()
    },
    releaseInTx(reservation) {
      const stored = reservations.get(rsvKey(reservation.workspaceId, reservation.id))
      if (stored?.state === "held") stored.state = "released"
      return Promise.resolve()
    },
    reapExpiredInTx(nowIso) {
      let count = 0
      for (const r of reservations.values()) {
        if (r.state === "held" && r.expiresAt <= nowIso) { r.state = "released"; count += 1 }
      }
      return Promise.resolve(count)
    },
  }
}
