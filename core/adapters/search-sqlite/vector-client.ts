import { existsSync } from "node:fs"
import * as path from "node:path"
import { Worker } from "node:worker_threads"

import type { Candidate, IndexFilter } from "../../application/ports/search-index"
import type { VectorWorkerRequest, VectorWorkerResponse } from "./vector-worker"

export class VectorWorkerTimeoutError extends Error {
  readonly code = "vector_timeout"
  constructor(timeoutMs: number) {
    super(`Vector worker query exceeded ${String(timeoutMs)} ms`)
    this.name = "VectorWorkerTimeoutError"
  }
}

export interface VectorWorkerClient {
  query(params: {
    readonly dbPath: string
    readonly generation: number
    readonly vector: Float32Array
    readonly filter: IndexFilter
    readonly limit: number
    readonly offset: number
    readonly busyTimeoutMs: number
    readonly timeoutMs: number
    readonly latch?: SharedArrayBuffer
  }): Promise<{ readonly candidates: readonly Candidate[]; readonly hasMore: boolean }>
  close(): Promise<void>
}

interface PendingJob {
  readonly resolve: (res: { readonly candidates: readonly Candidate[]; readonly hasMore: boolean }) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export function resolveVectorWorkerEntryPath(): string {
  const fromCwd = path.resolve(
    /*turbopackIgnore: true*/ process.cwd(),
    "core",
    "adapters",
    "search-sqlite",
    "vector-worker.ts",
  )
  if (existsSync(/*turbopackIgnore: true*/ fromCwd)) {
    return fromCwd
  }
  throw new Error(`Vector worker entry not found at ${fromCwd}`)
}

function failPendingJobs(pending: Map<number, PendingJob>, err: Error): void {
  for (const [id, job] of pending.entries()) {
    clearTimeout(job.timer)
    pending.delete(id)
    job.reject(err)
  }
}

function spawnVectorWorker(
  pending: Map<number, PendingJob>,
  onClear: () => void,
): Worker {
  const entryPath = resolveVectorWorkerEntryPath()
  // Reflect.construct avoids bundler static tracing of the runtime tsx worker entry.
  const w: Worker = Reflect.construct(Worker, [
    entryPath,
    { execArgv: ["--import", "tsx"] },
  ])
  w.unref()
  w.on("message", (msg: VectorWorkerResponse) => {
    const job = pending.get(msg.requestId)
    if (!job) return
    clearTimeout(job.timer)
    pending.delete(msg.requestId)
    if (msg.ok && msg.candidates !== undefined && msg.hasMore !== undefined) {
      job.resolve({ candidates: msg.candidates, hasMore: msg.hasMore })
    } else {
      job.reject(new Error(msg.error ?? "Vector worker query failed"))
    }
  })
  w.on("error", (err) => {
    onClear()
    failPendingJobs(pending, err instanceof Error ? err : new Error(String(err)))
  })
  w.on("exit", (code) => {
    onClear()
    if (pending.size > 0) {
      failPendingJobs(pending, new Error(`Vector worker exited unexpectedly (${String(code)})`))
    }
  })
  return w
}

export function createVectorWorkerClient(): VectorWorkerClient {
  let worker: Worker | null = null
  let nextId = 1
  const pending = new Map<number, PendingJob>()

  const ensureWorker = (): Worker => {
    worker ??= spawnVectorWorker(pending, () => {
      worker = null
    })
    return worker
  }

  return {
    query(params) {
      const w = ensureWorker()
      const requestId = nextId
      nextId += 1
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(new VectorWorkerTimeoutError(params.timeoutMs))
        }, params.timeoutMs)
        pending.set(requestId, { resolve, reject, timer })
        const msg: VectorWorkerRequest = {
          requestId,
          dbPath: params.dbPath,
          generation: params.generation,
          vector: params.vector,
          filter: params.filter,
          limit: params.limit,
          offset: params.offset,
          busyTimeoutMs: params.busyTimeoutMs,
          latch: params.latch,
        }
        w.postMessage(msg, [])
      })
    },
    async close(): Promise<void> {
      failPendingJobs(pending, new Error("Vector worker closed"))
      const w = worker
      worker = null
      if (w) await w.terminate()
    },
  }
}
