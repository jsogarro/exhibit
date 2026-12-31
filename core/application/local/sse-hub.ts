export interface SseStreamHandle {
  readonly sendShutdown: () => void
}

export interface SseHubOptions {
  readonly maxPerPrincipal?: number
}

export interface SseHub {
  readonly register: (handle: SseStreamHandle, principalKey?: string) => () => void
  readonly tryRegister: (handle: SseStreamHandle, principalKey: string) => (() => void) | null
  readonly activeCount: (principalKey?: string) => number
  readonly maxPerPrincipal: number
  readonly shutdownAll: () => void
}

export function createSseHub(options: SseHubOptions = {}): SseHub {
  const maxPerPrincipal = options.maxPerPrincipal ?? 5
  const handles = new Map<SseStreamHandle, string | null>()
  const countsByPrincipal = new Map<string, number>()

  function remove(handle: SseStreamHandle): void {
    const key = handles.get(handle)
    if (key === undefined) return
    handles.delete(handle)
    if (key !== null) {
      const next = (countsByPrincipal.get(key) ?? 1) - 1
      if (next <= 0) countsByPrincipal.delete(key)
      else countsByPrincipal.set(key, next)
    }
  }

  return {
    maxPerPrincipal,
    register(handle, principalKey) {
      const key = principalKey ?? null
      handles.set(handle, key)
      if (key !== null) {
        countsByPrincipal.set(key, (countsByPrincipal.get(key) ?? 0) + 1)
      }
      return () => {
        remove(handle)
      }
    },
    tryRegister(handle, principalKey) {
      const current = countsByPrincipal.get(principalKey) ?? 0
      if (current >= maxPerPrincipal) return null
      handles.set(handle, principalKey)
      countsByPrincipal.set(principalKey, current + 1)
      return () => {
        remove(handle)
      }
    },
    activeCount(principalKey) {
      if (principalKey !== undefined) {
        return countsByPrincipal.get(principalKey) ?? 0
      }
      return handles.size
    },
    shutdownAll() {
      for (const handle of Array.from(handles.keys())) {
        handle.sendShutdown()
        remove(handle)
      }
    },
  }
}
