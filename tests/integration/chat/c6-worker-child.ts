import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { installOfflineGuard } from "../../setup-node"
import { modelOutcome } from "../stage2/helpers"

installOfflineGuard()

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

function makeNumericDraft(dvId: string, tableItv: string) {
  return modelOutcome({
    sentences: [
      {
        kind: "numeric",
        sentenceId: "n_2023",
        entity: "Headline CPI",
        metric: "Headline CPI",
        period: "2023",
        unit: { kind: "percent", scale: "one" },
        value: 4.1,
        hedged: false,
        ref: { documentVersionId: dvId, itemVersionId: tableItv, cellId: `${tableItv}.r1c1` },
      },
    ],
  })
}

async function main(): Promise<void> {
  const mode = process.env.C6_CHILD_MODE ?? "complete"
  const dvId = process.env.C6_DV_ID ?? ""
  const tableItv = process.env.C6_TABLE_ITV ?? ""
  const { config } = loadConfig()

  const transport = createFakeGatewayTransport(async (req) => {
    if (req.task !== "answer.plan") return makeNumericDraft(dvId, tableItv)
    if (mode === "stall_for_kill") {
      process.stdout.write("CLAIMED_AND_STALLED\n")
      await new Promise<never>((resolve) => { void resolve })
    }
    if (mode === "delay_11s") {
      process.stdout.write("PLAN_STARTED\n")
      await delay(11_200)
    }
    return modelOutcome({ requested: [{ entity: "Headline CPI", period: "2023" }], nextQuery: null })
  })

  const container = compose(config, { role: "worker", gatewayTransport: transport })
  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  const loop = createWorkerJobLoop({
    workerId: `c6-os-worker-${String(process.pid)}`,
    queue: container.sqliteJobs ?? container.jobs,
    registry,
    services: container.services,
    concurrency: 1,
    leaseMs: config.CS_JOB_LEASE_MS,
    pollIntervalMs: 50,
    heartbeatIntervalMs: mode === "stall_for_kill" ? 1_000 : 2_000,
    reapIntervalMs: 500,
  })
  loop.start()
  process.stdout.write("WORKER_READY\n")

  const shutdown = async (): Promise<void> => {
    await loop.stop(2_000)
    await container.close()
    process.exit(0)
  }
  process.once("SIGTERM", () => { void shutdown() })
  process.once("SIGINT", () => { void shutdown() })
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
