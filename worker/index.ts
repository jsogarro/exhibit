import * as path from "node:path"
import { pathToFileURL } from "node:url"

import type { AppConfig } from "../core/config/schema"
import { loadConfigOrExit } from "../core/config/load"
import { compose, createDataRootTools, prepareCorpusDataRoot } from "../core/compose"
import { openDataRoot } from "../core/application/dataroot"
import { createHandlerRegistry, registerMaintenanceHandlers } from "./handlers"
import { createWorkerJobLoop } from "./job-loop"
import { createSchedulerLoop } from "./scheduler-loop"

export * from "./handlers"
export * from "./job-loop"
export * from "./scheduler-loop"

export interface StartWorkerOptions {
  readonly workerId?: string
  readonly supervised?: boolean
  readonly shutdownGraceMs?: number
}

const logWarn = (msg: string): void => {
  console.warn(msg)
}

async function prepareWorkerRoot(config: AppConfig, supervised: boolean): Promise<void> {
  const rootTools = createDataRootTools()
  await openDataRoot(config.CS_DATA_ROOT, {
    catalogFiles: rootTools.catalogFiles,
    disk: rootTools.disk,
    mode: supervised ? "verify-only" : "prepare",
    prepare: supervised ? undefined : (root) => prepareCorpusDataRoot(root),
    onWarn: logWarn,
  })
}

async function sweepWorkerTmpIfStandalone(
  config: AppConfig,
  container: ReturnType<typeof compose>,
  supervised: boolean,
): Promise<void> {
  const sqliteJobs = container.sqliteJobs
  if (supervised || !sqliteJobs) return
  await openDataRoot(config.CS_DATA_ROOT, {
    catalogFiles: container.catalogFiles,
    disk: container.disk,
    mode: "prepare",
    prepare: (root) => prepareCorpusDataRoot(root),
    isJobActive: (jobId) => sqliteJobs.isJobActive(jobId),
    onWarn: logWarn,
  })
}

export async function startWorkerProcess(options: StartWorkerOptions = {}): Promise<{
  readonly stop: () => Promise<void>
}> {
  const { config } = loadConfigOrExit()
  const supervised = options.supervised ?? process.env.EXHIBIT_SUPERVISED === "1"
  const workerId = options.workerId ?? `worker-${String(process.pid)}`
  const shutdownGraceMs = options.shutdownGraceMs ?? 25_000

  await prepareWorkerRoot(config, supervised)
  const container = compose(config, { role: "worker" })
  await sweepWorkerTmpIfStandalone(config, container, supervised)
  await container.services.conversations?.repairStranded()

  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)

  const jobLoop = createWorkerJobLoop({
    workerId,
    queue: container.sqliteJobs ?? container.jobs,
    registry,
    services: container.services,
    concurrency: config.CS_WORKER_CONCURRENCY,
    leaseMs: config.CS_JOB_LEASE_MS,
  })
  const schedulerLoop = container.schedules
    ? createSchedulerLoop({ ownerId: workerId, leases: container.leases, schedules: container.schedules, clock: container.clock })
    : null

  container.shutdownHooks.push(async () => {
    await schedulerLoop?.stop()
    await jobLoop.stop(shutdownGraceMs)
  })
  jobLoop.start()
  schedulerLoop?.start()

  let stopping = false
  return {
    stop: async () => {
      if (stopping) return
      stopping = true
      await container.close()
    },
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const state: {
    stopRequested: boolean
    running: { readonly stop: () => Promise<void> } | null
  } = { stopRequested: false, running: null }
  const onSignal = (): void => {
    if (state.stopRequested) return
    state.stopRequested = true
    if (state.running) {
      void state.running.stop().then(() => { process.exit(0) })
    }
  }
  process.on("SIGTERM", onSignal)
  process.on("SIGINT", onSignal)
  state.running = await startWorkerProcess()
  if (state.stopRequested) {
    await state.running.stop()
    process.exit(0)
  }
}
