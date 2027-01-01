import { existsSync, readFileSync } from "node:fs"
import http from "node:http"
import type { Socket } from "node:net"
import * as path from "node:path"

import next from "next"

import { installOfflineGuard } from "../../setup-node"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { compose, CONTAINER_SYMBOL } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Clock } from "../../../core/domain/clock"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { startControlServer } from "./control"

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

async function startNextHttpServer(opts: {
  readonly repoRoot: string
  readonly port: number
  readonly trackedStreams: Set<{ readonly path: string; readonly socket: Socket }>
}): Promise<http.Server> {
  const app = next({ dev: false, dir: opts.repoRoot, hostname: "127.0.0.1", port: opts.port })
  await app.prepare()
  const handle = app.getRequestHandler()

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/"
    const isSse = reqUrl.includes("/events") || (req.headers.accept ?? "").includes("text/event-stream")
    if (isSse) {
      const entry = { path: reqUrl, socket: req.socket }
      opts.trackedStreams.add(entry)
      res.once("close", () => {
        opts.trackedStreams.delete(entry)
      })
      res.once("finish", () => {
        opts.trackedStreams.delete(entry)
      })
    }
    void handle(req, res)
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(opts.port, "127.0.0.1", () => {
      resolve()
    })
  })
  return server
}

async function main(): Promise<void> {
  const repoRoot = process.env.EXHIBIT_UI_REPO_ROOT ?? process.cwd()
  const port = Number(process.env.PORT ?? "0")
  const controlPort = Number(process.env.CONTROL_PORT ?? "0")
  const dataRoot = process.env.CS_DATA_ROOT
  if (!dataRoot || !port || !controlPort) {
    throw new Error("runner.ts requires CS_DATA_ROOT, PORT, and CONTROL_PORT")
  }

  let clockOffsetMs = 0
  const clock: Clock = { now: () => new Date(Date.now() + clockOffsetMs) }
  const { latches, latchTask, releaseTask, clearLatches } = createLatchController()
  const { container, fakeGateway } = createControlledContainer(latches, clock)
  const trackedStreams = new Set<{ readonly path: string; readonly socket: Socket }>()
  const server = await startNextHttpServer({ repoRoot, port, trackedStreams })

  const control = await startControlServer(controlPort, {
    dbPath: path.join(dataRoot, "catalog.db"),
    container,
    latchTask,
    releaseTask,
    clearLatches,
    advanceClockMs: (ms: number) => {
      clockOffsetMs += ms
      return clock.now().toISOString()
    },
    resetClock: () => {
      clockOffsetMs = 0
    },
    getGatewayRequests: () => ({
      count: fakeGateway.requests.length,
      tasks: fakeGateway.requests.map((r) => r.task),
    }),
    trackedStreams,
  })

  const token = container.getLocalToken()
  const url = `http://127.0.0.1:${String(port)}`
  const shutdown = async (): Promise<void> => {
    clearLatches()
    control.server.closeAllConnections()
    await control.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
    await container.close()
    process.exit(0)
  }

  process.once("SIGTERM", () => { void shutdown() })
  process.once("SIGINT", () => { void shutdown() })
  process.stdout.write(
    `${JSON.stringify({ ready: true, url, port, controlUrl: control.url, token, tokenUrl: `${url}/auth/local?token=${token}`, dataRoot })}\n`,
  )
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
