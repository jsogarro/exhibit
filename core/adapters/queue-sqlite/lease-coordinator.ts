import type { Clock } from "../../domain/clock"
import type { LeaseHandle, LeaseStore } from "../../application/ports/lease"

export class BlobsLeaseTimeoutError extends Error {
  readonly code = "blobs_lease_timeout"
  readonly retryable = true

  constructor(waitMs: number) {
    super(`Timed out waiting ${String(waitMs)} ms for blobs lease`)
    this.name = "BlobsLeaseTimeoutError"
  }
}

export interface AcquireWithWaitOptions {
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly name: string
  readonly ownerId: string
  readonly ttlMs: number
  readonly maxWaitMs: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
  readonly onWaitingTick?: () => Promise<void> | void
  readonly signal?: AbortSignal
}

const BACKOFF_INITIAL_MS = 250
const BACKOFF_MAX_MS = 5_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function holdKey(name: string, ownerId: string): string {
  return `${name}\0${ownerId}`
}

export async function acquireLeaseWithWait(options: AcquireWithWaitOptions): Promise<LeaseHandle> {
  const sleep = options.sleep ?? defaultSleep
  const random = options.random ?? Math.random
  const deadlineMs = options.clock.now().getTime() + options.maxWaitMs
  let backoffMs = BACKOFF_INITIAL_MS

  for (let attempt = 0; attempt < Number.MAX_SAFE_INTEGER; attempt += 1) {
    if (options.signal?.aborted) throw new BlobsLeaseTimeoutError(options.maxWaitMs)
    const handle = await options.leases.acquire(options.name, options.ownerId, options.ttlMs)
    if (handle) return handle
    const remaining = deadlineMs - options.clock.now().getTime()
    if (remaining <= 0) throw new BlobsLeaseTimeoutError(options.maxWaitMs)
    const jittered = Math.max(1, Math.round(backoffMs * (0.8 + random() * 0.4)))
    await options.onWaitingTick?.()
    await sleep(Math.min(remaining, jittered))
    backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2)
  }
  throw new BlobsLeaseTimeoutError(options.maxWaitMs)
}

interface ActiveHold {
  handle: LeaseHandle
  depth: number
  readonly reentrant: boolean
  readonly ttlMs: number
  lastRenewedMs: number
}

export interface WithLeaseParams {
  readonly name: string
  readonly ownerId: string
  readonly reentrant?: boolean
  readonly ttlMs?: number
  readonly maxWaitMs?: number
  readonly onWaitingTick?: () => Promise<void> | void
  readonly signal?: AbortSignal
}

export interface LeaseCoordinatorOptions {
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly ttlMs: number
  readonly maxWaitMs: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
}

export interface LeaseCoordinator {
  withLease<T>(
    params: WithLeaseParams,
    fn: (handle: LeaseHandle, renewIfNeeded: () => Promise<boolean>) => Promise<T>,
  ): Promise<T>
  activeDepth(name: string, ownerId: string): number
}

function makeRenewer(
  getHold: () => ActiveHold,
  updateHold: (next: { readonly handle: LeaseHandle; readonly lastRenewedMs: number }) => void,
  opts: { readonly leases: LeaseStore; readonly clock: Clock },
): () => Promise<boolean> {
  return async () => {
    const cur = getHold()
    const nowMs = opts.clock.now().getTime()
    if (nowMs - cur.lastRenewedMs < Math.floor(cur.ttlMs / 3)) return true
    const ok = await opts.leases.renew(cur.handle.name, cur.handle.ownerId, cur.handle.epoch, cur.ttlMs)
    if (ok) {
      updateHold({
        handle: { ...cur.handle, expiresAt: new Date(nowMs + cur.ttlMs).toISOString() },
        lastRenewedMs: nowMs,
      })
    }
    return ok
  }
}

async function runWithHold<T>(params: {
  readonly holds: Map<string, ActiveHold>
  readonly key: string
  readonly hold: ActiveHold
  readonly options: LeaseCoordinatorOptions
  readonly fn: (handle: LeaseHandle, renewIfNeeded: () => Promise<boolean>) => Promise<T>
}): Promise<T> {
  const { holds, key, hold, options, fn } = params
  const renewer = makeRenewer(
    () => hold,
    (next) => {
      hold.handle = next.handle
      hold.lastRenewedMs = next.lastRenewedMs
    },
    { leases: options.leases, clock: options.clock },
  )
  try {
    return await fn(hold.handle, renewer)
  } finally {
    hold.depth -= 1
    if (hold.depth === 0) {
      if (hold.reentrant && holds.get(key) === hold) holds.delete(key)
      await options.leases.release(hold.handle.name, hold.handle.ownerId, hold.handle.epoch)
    }
  }
}

export function createLeaseCoordinator(options: LeaseCoordinatorOptions): LeaseCoordinator {
  const holds = new Map<string, ActiveHold>()
  return {
    activeDepth: (name, ownerId) => holds.get(holdKey(name, ownerId))?.depth ?? 0,
    async withLease<T>(
      params: WithLeaseParams,
      fn: (handle: LeaseHandle, renewIfNeeded: () => Promise<boolean>) => Promise<T>,
    ): Promise<T> {
      const reentrant = params.reentrant ?? true
      const ttlMs = params.ttlMs ?? options.ttlMs
      const key = holdKey(params.name, params.ownerId)
      const existing = holds.get(key)
      if (existing && reentrant && existing.reentrant) {
        existing.depth += 1
        return runWithHold({ holds, key, hold: existing, options, fn })
      }
      const handle = await acquireLeaseWithWait({
        leases: options.leases,
        clock: options.clock,
        name: params.name,
        ownerId: params.ownerId,
        ttlMs,
        maxWaitMs: params.maxWaitMs ?? options.maxWaitMs,
        sleep: options.sleep,
        random: options.random,
        onWaitingTick: params.onWaitingTick,
        signal: params.signal,
      })
      const hold: ActiveHold = { handle, depth: 1, reentrant, ttlMs, lastRenewedMs: options.clock.now().getTime() }
      if (reentrant) holds.set(key, hold)
      return runWithHold({ holds, key, hold, options, fn })
    },
  }
}
