import type { Clock } from "../core/domain/clock"
import type { LeaseHandle, LeaseStore } from "../core/application/ports/lease"

export interface DueScheduleRunner {
  runDue(
    lease: LeaseHandle,
    limit?: number,
  ): Promise<{ readonly evaluated: number; readonly enqueued: number }>
}

export interface SchedulerLoopOptions {
  readonly ownerId: string
  readonly leases: LeaseStore
  readonly schedules: DueScheduleRunner
  readonly clock: Clock
  readonly leaseTtlMs?: number
  readonly tickIntervalMs?: number
  readonly renewIntervalMs?: number
}

export interface SchedulerTickOutcome {
  readonly acquired: boolean
  readonly evaluated: number
  readonly enqueued: number
}

export interface SchedulerLoop {
  start(): void
  stop(): Promise<void>
  tick(): Promise<SchedulerTickOutcome>
  release(): Promise<void>
}

interface SchedulerLeaseState {
  readonly currentLease: LeaseHandle | null
  readonly lastRenewMs: number
}

async function refreshOrAcquireLease(
  prev: SchedulerLeaseState,
  opts: {
    readonly ownerId: string
    readonly leases: LeaseStore
    readonly clock: Clock
    readonly leaseTtlMs: number
    readonly renewIntervalMs: number
  },
): Promise<SchedulerLeaseState> {
  const nowMs = opts.clock.now().getTime()
  const held = prev.currentLease
  if (held && Date.parse(held.expiresAt) > nowMs) {
    if (nowMs - prev.lastRenewMs < opts.renewIntervalMs) {
      return prev
    }
    const ok = await opts.leases.renew(held.name, held.ownerId, held.epoch, opts.leaseTtlMs)
    if (ok) {
      return {
        currentLease: { ...held, expiresAt: new Date(nowMs + opts.leaseTtlMs).toISOString() },
        lastRenewMs: nowMs,
      }
    }
  }
  const acquired = await opts.leases.acquire("scheduler", opts.ownerId, opts.leaseTtlMs)
  return { currentLease: acquired, lastRenewMs: acquired ? nowMs : 0 }
}

export function createSchedulerLoop(options: SchedulerLoopOptions): SchedulerLoop {
  const leaseTtlMs = options.leaseTtlMs ?? 30_000
  const tickIntervalMs = options.tickIntervalMs ?? 15_000
  const renewIntervalMs = options.renewIntervalMs ?? 10_000
  let state: SchedulerLeaseState = { currentLease: null, lastRenewMs: 0 }
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let stopping = false

  const releaseLease = async (): Promise<void> => {
    const held = state.currentLease
    state = { currentLease: null, lastRenewMs: 0 }
    if (held) await options.leases.release(held.name, held.ownerId, held.epoch)
  }

  return {
    async tick(): Promise<SchedulerTickOutcome> {
      if (stopping) return { acquired: false, evaluated: 0, enqueued: 0 }
      state = await refreshOrAcquireLease(state, {
        ownerId: options.ownerId,
        leases: options.leases,
        clock: options.clock,
        leaseTtlMs,
        renewIntervalMs,
      })
      const lease = state.currentLease
      if (!lease) return { acquired: false, evaluated: 0, enqueued: 0 }
      const res = await options.schedules.runDue(lease)
      return { acquired: true, evaluated: res.evaluated, enqueued: res.enqueued }
    },
    start(): void {
      if (tickTimer) return
      stopping = false
      void this.tick()
      tickTimer = setInterval(() => { void this.tick() }, tickIntervalMs)
    },
    release: releaseLease,
    async stop(): Promise<void> {
      stopping = true
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
      await releaseLease()
    },
  }
}
