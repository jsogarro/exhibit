import { existsSync, readFileSync } from "node:fs"
import type http from "node:http"
import type { Socket } from "node:net"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import next from "next"

import { installOfflineGuard } from "../../setup-node"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { compose, CONTAINER_SYMBOL } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Clock } from "../../../core/domain/clock"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { startControlServer } from "./control"
import {
  closeHttpServer,
  createClockControl,
  createNextHttpServer,
  listenLoopback,
  parseListenPort,
  type NextRequestHandler,
} from "./listen"

installOfflineGuard()

interface LatchGate {
  readonly promise: Promise<void>
  readonly release: () => void
}

function createLatchController() {
  const latches = new Map<string, LatchGate>()
  const latchTask = (task: string): void => {
    if (latches.has(task)) return
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    latches.set(task, { promise, release })
  }
  const releaseTask = (task: string): void => {
    const gate = latches.get(task)
    if (!gate) return
    latches.delete(task)
    gate.release()
  }
  const clearLatches = (): void => {
    for (const [task, gate] of Array.from(latches.entries())) {
      latches.delete(task)
      gate.release()
    }
  }
  return { latches, latchTask, releaseTask, clearLatches }
}

function recordedChatPayload(task: string): unknown {
  const recPath = process.env.EXHIBIT_UI_CHAT_RECORDINGS_FILE
  if (!recPath || !existsSync(recPath)) return null
  const parsed = JSON.parse(readFileSync(recPath, "utf8")) as Readonly<Record<string, unknown>>
  const reply = parsed[task]
  if (reply === undefined) return null
  return {
    choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "stop" }],
  }
}

function fakeGatewayPayloadFor(req: { readonly task: string; readonly payload: { readonly kind: string; readonly input?: string | readonly string[] } }): unknown {
  const recorded = recordedChatPayload(req.task)
  if (recorded !== null) return recorded
  if (req.payload.kind === "embeddings") {
    const inputs = typeof req.payload.input === "string" ? [req.payload.input] : (req.payload.input ?? [""])
    return { embeddings: inputs.map(() => Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))) }
  }
  if (req.task === "extract.page.detect") {
    return {
      choices: [
        {
          message: {
            content: JSON.stringify({
              items: [
                {
                  kind: "chart",
                  title: "Synthetic Output Growth",
                  title_printed: true,
                  summary: "Deterministic local replay chart",
                  key_figures: ["12.5%"],
                  box_2d: [270, 100, 770, 850],
                },
              ],
            }),
          },
          finish_reason: "stop",
        },
      ],
    }
  }
  return { ok: true, task: req.task }
}

function createControlledContainer(latches: Map<string, LatchGate>, clock: Clock) {
  const fakeGateway = createFakeGatewayTransport(async (req) => {
    const gate = latches.get(req.task)
    if (gate) await gate.promise
    return {
      kind: "ok",
      payload: fakeGatewayPayloadFor(req),
      actualModel: req.model,
      actualProvider: req.provider.order[0] ?? "fake",
      inputTokens: 16,
      outputTokens: 16,
      providerCostUsd: 0,
      latencyMs: 1,
    }
  })

  const { config } = loadConfig()
  const container = compose(config, { clock, gatewayTransport: fakeGateway, role: "worker" })
  const bag = globalThis as Record<symbol, unknown>
  bag[CONTAINER_SYMBOL] = container

  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  registry.register("test.noop", () => Promise.resolve())
  const jobLoop = createWorkerJobLoop({
    workerId: `ui-test-worker-${String(process.pid)}`,
    queue: container.sqliteJobs ?? container.jobs,
    registry,
    services: container.services,
    concurrency: 2,
    leaseMs: config.CS_JOB_LEASE_MS,
    pollIntervalMs: 50,
  })
  container.shutdownHooks.push(async () => {
    await jobLoop.stop(3_000)
  })
  jobLoop.start()
  return { container, fakeGateway }
}

interface CleanupTracker {
  readonly setServer: (s: http.Server) => void
  readonly setContainer: (c: ReturnType<typeof createControlledContainer>["container"]) => void
  readonly setControl: (c: Awaited<ReturnType<typeof startControlServer>>) => void
  readonly closeAll: () => Promise<void>
}

function createCleanupTracker(clearLatches: () => void): CleanupTracker {
  let control: Awaited<ReturnType<typeof startControlServer>> | null = null
  let server: http.Server | null = null
  let container: ReturnType<typeof createControlledContainer>["container"] | null = null
  return {
    setServer: (s) => { server = s },
    setContainer: (c) => { container = c },
    setControl: (c) => { control = c },
    closeAll: async () => {
      clearLatches()
      const [ctrl, srv, cont] = [control, server, container]
      control = null
      server = null
      container = null
      if (ctrl) await closeHttpServer(ctrl.server)
      if (srv) await closeHttpServer(srv)
      if (cont) await cont.close()
    },
  }
}

function installShutdownHandlers(tracker: CleanupTracker): void {
  let shuttingDown = false
  const shutdown = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    void tracker.closeAll()
      .then(() => { process.exit(0) })
      .catch((err: unknown) => {
        console.error("UI test server shutdown failed:", err)
        process.exit(1)
      })
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}

async function bootServers(opts: {
  readonly repoRoot: string
  readonly dataRoot: string
  readonly requestedPort: number
  readonly requestedControlPort: number
  readonly tracker: CleanupTracker
  readonly latches: ReturnType<typeof createLatchController>
}): Promise<void> {
  const { clock, advanceClockMs, resetClock } = createClockControl()
  const trackedStreams = new Set<{ readonly path: string; readonly socket: Socket }>()
  let handle: NextRequestHandler | null = null

  const server = createNextHttpServer(trackedStreams, () => handle)
  opts.tracker.setServer(server)
  const actualPort = await listenLoopback(server, opts.requestedPort, "Next HTTP server")
  server.on("error", (err) => { console.error("Next HTTP server error:", err) })
  process.env.PORT = String(actualPort)

  const { container, fakeGateway } = createControlledContainer(opts.latches.latches, clock)
  opts.tracker.setContainer(container)

  const app = next({ dev: false, dir: opts.repoRoot, hostname: "127.0.0.1", port: actualPort })
  await app.prepare()
  handle = app.getRequestHandler()

  const control = await startControlServer(opts.requestedControlPort, {
    dbPath: path.join(opts.dataRoot, "catalog.db"),
    container,
    latchTask: opts.latches.latchTask,
    releaseTask: opts.latches.releaseTask,
    clearLatches: opts.latches.clearLatches,
    advanceClockMs,
    resetClock,
    getGatewayRequests: () => ({
      count: fakeGateway.requests.length,
      tasks: fakeGateway.requests.map((r) => r.task),
    }),
    trackedStreams,
  })
  opts.tracker.setControl(control)
  process.env.CONTROL_PORT = String(control.port)

  const token = container.getLocalToken()
  const url = `http://127.0.0.1:${String(actualPort)}`
  installShutdownHandlers(opts.tracker)
  process.stdout.write(
    `${JSON.stringify({ ready: true, url, port: actualPort, controlUrl: control.url, token, tokenUrl: `${url}/auth/local?token=${token}`, dataRoot: opts.dataRoot })}\n`,
  )
}

async function main(): Promise<void> {
  const dataRoot = process.env.CS_DATA_ROOT
  if (!dataRoot) throw new Error("runner.ts requires CS_DATA_ROOT")
  const latches = createLatchController()
  const tracker = createCleanupTracker(latches.clearLatches)
  try {
    await bootServers({
      repoRoot: process.env.EXHIBIT_UI_REPO_ROOT ?? process.cwd(),
      dataRoot,
      requestedPort: parseListenPort(process.env.PORT, "PORT"),
      requestedControlPort: parseListenPort(process.env.CONTROL_PORT, "CONTROL_PORT"),
      tracker,
      latches,
    })
  } catch (err) {
    try {
      await tracker.closeAll()
    } catch (cleanupErr) {
      console.error("UI test server cleanup failed:", cleanupErr)
    }
    throw err
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
