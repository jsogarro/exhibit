import { existsSync } from "node:fs"
import * as path from "node:path"
import { Worker } from "node:worker_threads"

export interface VacuumWorkerResult {
  readonly ok: boolean
  readonly busy: boolean
  readonly checkpointRetries: number
  readonly sqliteTmpDir: string
  readonly error?: string
}

const MAX_CHECKPOINT_RETRIES = 5

function resolveVacuumWorkerEntry(): string {
  const fromCwd = path.resolve(
    /*turbopackIgnore: true*/ process.cwd(),
    "core",
    "adapters",
    "catalog-sqlite",
    "vacuum-worker.ts",
  )
  if (!existsSync(/*turbopackIgnore: true*/ fromCwd)) {
    throw new Error(`Vacuum worker entry not found at ${fromCwd}`)
  }
  return fromCwd
}

export function runVacuumInWorkerThread(params: {
  readonly dbPath: string
  readonly kind: "catalog" | "index" | "embed"
  readonly sqliteTmpDir: string
  readonly checkpointRetryDelayMs: number
  readonly onLockAcquired?: () => Promise<void> | void
}): Promise<VacuumWorkerResult> {
  const entry = resolveVacuumWorkerEntry()
  const workerData = {
    dbPath: params.dbPath,
    kind: params.kind,
    sqliteTmpDir: params.sqliteTmpDir,
    maxCheckpointRetries: MAX_CHECKPOINT_RETRIES,
    checkpointRetryDelayMs: params.checkpointRetryDelayMs,
    holdLockMsForTest: params.onLockAcquired ? 180 : 0,
  }
  return new Promise<VacuumWorkerResult>((resolve, reject) => {
    const worker: Worker = Reflect.construct(Worker, [entry, { execArgv: ["--import", "tsx"], workerData }])
    let settled = false
    let hookPromise: Promise<void> = Promise.resolve()
    const fail = (err: unknown): void => {
      if (settled) return
      settled = true
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    worker.on("message", (msg: { readonly type?: string; readonly result?: VacuumWorkerResult }) => {
      if (msg.type === "lock_acquired" && params.onLockAcquired) {
        hookPromise = Promise.resolve(params.onLockAcquired()).catch(() => { /* ignore test hook error */ })
        return
      }
      if (msg.type === "done" && msg.result) {
        const finalResult = msg.result
        settled = true
        void hookPromise.finally(() => { resolve(finalResult) })
      }
    })
    worker.on("error", fail)
    worker.on("exit", (code) => { fail(`Vacuum worker exited unexpectedly (${String(code)})`) })
  })
}
