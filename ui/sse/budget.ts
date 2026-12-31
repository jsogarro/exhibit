export interface ConnectionBudgetOptions {
  readonly maxConnections?: number
  readonly maxConcurrentPuts?: number
}

export interface StreamAcquireOptions {
  readonly lastVisibleAt?: number
  readonly onPreempt: () => void
}

export interface StreamLease {
  readonly acquired: boolean
  readonly release: () => void
}

export interface PutLease {
  readonly release: () => void
}

export interface BudgetSnapshot {
  readonly streams: number
  readonly puts: number
  readonly total: number
}

export interface ConnectionBudget {
  readonly acquireStream: (id: string, options: StreamAcquireOptions) => StreamLease
  readonly touchStreamVisibility: (id: string, visibleAt?: number) => void
  readonly acquirePut: (signal?: AbortSignal) => Promise<PutLease>
  readonly subscribe: (listener: () => void) => () => void
  readonly snapshot: () => BudgetSnapshot
}

interface ActiveStreamEntry {
  readonly id: string
  lastVisibleAt: number
  readonly onPreempt: () => void
}

interface PendingPutWaiter {
  readonly resolve: (lease: PutLease) => void
  readonly reject: (err: unknown) => void
  readonly cleanup: () => void
}

interface BudgetCoreState {
  readonly maxConnections: number
  readonly maxPuts: number
  readonly activeStreams: Map<string, ActiveStreamEntry>
  readonly activePuts: Set<symbol>
  readonly putWaiters: PendingPutWaiter[]
  readonly listeners: Set<() => void>
  readonly nextSeq: () => number
}

const DEFAULT_MAX_CONNECTIONS = 5
const DEFAULT_MAX_PUTS = 2

const NOOP = (): void => {
  // Intentional no-op release for unacquired lease
}

function notifyListeners(state: BudgetCoreState): void {
  for (const listener of state.listeners) listener()
}

function preemptLeastRecentlyVisible(state: BudgetCoreState): boolean {
  let victim: ActiveStreamEntry | null = null
  for (const entry of state.activeStreams.values()) {
    if (!victim || entry.lastVisibleAt < victim.lastVisibleAt) victim = entry
  }
  if (!victim) return false
  state.activeStreams.delete(victim.id)
  victim.onPreempt()
  return true
}

function grantPutSlot(state: BudgetCoreState): PutLease {
  while (state.activeStreams.size + state.activePuts.size >= state.maxConnections) {
    if (!preemptLeastRecentlyVisible(state)) break
  }
  const token = Symbol("put")
  state.activePuts.add(token)
  notifyListeners(state)

  return {
    release: () => {
      if (!state.activePuts.delete(token)) return
      drainWaiters(state)
      notifyListeners(state)
    },
  }
}

function drainWaiters(state: BudgetCoreState): void {
  while (state.putWaiters.length > 0 && state.activePuts.size < state.maxPuts) {
    const next = state.putWaiters.shift()
    if (!next) break
    next.cleanup()
    next.resolve(grantPutSlot(state))
  }
}

function enqueuePutWaiter(state: BudgetCoreState, signal?: AbortSignal): Promise<PutLease> {
  return new Promise<PutLease>((resolve, reject) => {
    const onAbort = (): void => {
      const idx = state.putWaiters.indexOf(waiter)
      if (idx !== -1) state.putWaiters.splice(idx, 1)
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
    }
    const waiter: PendingPutWaiter = {
      resolve,
      reject,
      cleanup: () => { signal?.removeEventListener("abort", onAbort) },
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    state.putWaiters.push(waiter)
  })
}

function acquireStreamSlot(state: BudgetCoreState, id: string, opts: StreamAcquireOptions): StreamLease {
  const release = (): void => {
    if (state.activeStreams.delete(id)) notifyListeners(state)
  }
  const existing = state.activeStreams.get(id)
  if (existing) {
    existing.lastVisibleAt = opts.lastVisibleAt ?? state.nextSeq()
    return { acquired: true, release }
  }
  if (state.activeStreams.size + state.activePuts.size >= state.maxConnections) {
    return { acquired: false, release: NOOP }
  }
  state.activeStreams.set(id, { id, lastVisibleAt: opts.lastVisibleAt ?? state.nextSeq(), onPreempt: opts.onPreempt })
  notifyListeners(state)
  return { acquired: true, release }
}

export function createConnectionBudget(options: ConnectionBudgetOptions = {}): ConnectionBudget {
  let seq = 0
  const state: BudgetCoreState = {
    maxConnections: options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    maxPuts: options.maxConcurrentPuts ?? DEFAULT_MAX_PUTS,
    activeStreams: new Map<string, ActiveStreamEntry>(),
    activePuts: new Set<symbol>(),
    putWaiters: [],
    listeners: new Set<() => void>(),
    nextSeq: () => {
      seq += 1
      return seq
    },
  }

  return {
    acquireStream: (id, opts) => acquireStreamSlot(state, id, opts),
    touchStreamVisibility(id, visibleAt) {
      const entry = state.activeStreams.get(id)
      if (entry) entry.lastVisibleAt = visibleAt ?? state.nextSeq()
    },
    acquirePut(signal) {
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
        )
      }
      return state.activePuts.size < state.maxPuts
        ? Promise.resolve(grantPutSlot(state))
        : enqueuePutWaiter(state, signal)
    },
    subscribe(listener) {
      state.listeners.add(listener)
      return () => { state.listeners.delete(listener) }
    },
    snapshot: () => ({
      streams: state.activeStreams.size,
      puts: state.activePuts.size,
      total: state.activeStreams.size + state.activePuts.size,
    }),
  }
}

export const sharedConnectionBudget = createConnectionBudget()
