import { createHash } from "node:crypto"
import http from "node:http"
import type { Socket } from "node:net"

import BetterSqlite3 from "better-sqlite3"

import type { AppContainer } from "../../../core/compose"
import type { Task } from "../../../core/domain/ai/tasks"
import { closeHttpServer, listenLoopback } from "./listen"

export interface CatalogDigestSnapshot {
  readonly hash: string
  readonly tables: Readonly<Record<string, string>>
  readonly heldReservations: number
  readonly changedFrom: (other: CatalogDigestSnapshot) => readonly string[]
}

export interface ControlClient {
  readonly latch: (task: string) => Promise<void>
  readonly release: (task: string) => Promise<void>
  readonly advanceClock: (ms: number) => Promise<{ readonly nowIso: string }>
  readonly emit: (jobId: string, stage: string, detail?: Record<string, unknown>) => Promise<{ readonly seq: number }>
  readonly enqueueJob: (input: {
    readonly type: string
    readonly idempotencyKey: string
    readonly payloadJson?: string
  }) => Promise<{ readonly jobId: string }>
  readonly invokeGateway: (task: string) => Promise<{ readonly ok: boolean; readonly model?: string; readonly error?: string }>
  readonly gatewayRequests: () => Promise<{ readonly count: number; readonly tasks: readonly string[] }>
  readonly dropStreams: (filter?: string) => Promise<{ readonly dropped: number }>
  readonly digest: () => Promise<CatalogDigestSnapshot>
  readonly reset: () => Promise<void>
}

export interface ControlRuntime {
  readonly dbPath: string
  readonly container: AppContainer
  readonly latchTask: (task: string) => void
  readonly releaseTask: (task: string) => void
  readonly clearLatches: () => void
  readonly advanceClockMs: (ms: number) => string
  readonly resetClock: () => void
  readonly getGatewayRequests: () => { readonly count: number; readonly tasks: readonly string[] }
  readonly trackedStreams: Set<{ readonly path: string; readonly socket: Socket }>
}

const DIGEST_IGNORED_TABLES = new Set(["usage_ledger", "sqlite_sequence"])

function strField(body: Record<string, unknown>, key: string, fallback = ""): string {
  return typeof body[key] === "string" ? body[key] : fallback
}

export function computeCatalogDigest(dbPath: string): {
  readonly hash: string
  readonly tables: Record<string, string>
  readonly heldReservations: number
} {
  const db = new BetterSqlite3(dbPath, { readonly: true })
  try {
    const tableRows = db
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name asc")
      .all() as { readonly name: string }[]

    const tables: Record<string, string> = {}
    let heldReservations = 0

    for (const { name } of tableRows) {
      if (DIGEST_IGNORED_TABLES.has(name)) continue
      const sql =
        name === "usage_reservation"
          ? "select * from usage_reservation where state = 'held'"
          : `select * from "${name}"`
      const rows = db.prepare(sql).all().map((r) => JSON.stringify(r)).toSorted()
      if (name === "usage_reservation") heldReservations = rows.length
      tables[name] = createHash("sha256").update(JSON.stringify(rows)).digest("hex")
    }

    const hash = createHash("sha256").update(JSON.stringify(tables)).digest("hex")
    return { hash, tables, heldReservations }
  } finally {
    db.close()
  }
}

async function handleEmit(runtime: ControlRuntime, body: Record<string, unknown>): Promise<unknown> {
  const jobId = strField(body, "jobId")
  const stage = strField(body, "stage", "job.progress")
  const detail = JSON.stringify(body.detail ?? {})
  const principal = await runtime.container.localPrincipal.getLocalPrincipal()
  const nowIso = runtime.container.clock.now().toISOString()
  const db = new BetterSqlite3(runtime.dbPath)
  try {
    const next = db
      .prepare("select coalesce(max(seq), 0) + 1 as s from job_event where workspace_id = ? and job_id = ?")
      .get(principal.workspaceId, jobId) as { readonly s: number }
    db.prepare(
      "insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, ?, ?)",
    ).run(principal.workspaceId, jobId, next.s, nowIso, stage, detail)
    if (stage === "job.succeeded" || stage === "job.failed" || stage === "job.canceled") {
      db.prepare("update job set state = ?, finished_at = ?, updated_at = ? where workspace_id = ? and id = ?").run(
        stage.replace("job.", ""),
        nowIso,
        nowIso,
        principal.workspaceId,
        jobId,
      )
    }
    return { seq: next.s }
  } finally {
    db.close()
  }
}

async function handleInvokeGateway(runtime: ControlRuntime, body: Record<string, unknown>): Promise<unknown> {
  const task = strField(body, "task", "answer.write") as Task
  const principal = await runtime.container.localPrincipal.getLocalPrincipal()
  try {
    const routeReq = {
      workspaceId: principal.workspaceId,
      task,
      inputs: { approxInputTokens: 100, requiredCapabilities: ["json_schema" as const] },
      constraints: { privacy: runtime.container.config.CS_PRIVACY_LEVEL, maxCostUsd: 1 },
      jobId: null,
    }
    const decision = runtime.container.gateway.route(routeReq)
    const reserve = await runtime.container.usageMeter.reserve(principal, null, task, 1000)
    if (!reserve.ok) return { ok: false, error: `budget denied: ${reserve.reason}` }
    await runtime.container.gateway.call(
      routeReq,
      {
        kind: "chat",
        messages: [{ role: "user", content: "control probe" }],
        promptSha: decision.promptSha256,
        schemaSha: decision.schemaSha256,
      },
      (raw) => raw,
      { signal: AbortSignal.timeout(15_000), reservation: reserve.reservation, source: "web", requestId: "ui-control" },
    )
    return { ok: true, model: decision.model }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function dropMatchingStreams(runtime: ControlRuntime, filter?: string): number {
  let dropped = 0
  for (const entry of Array.from(runtime.trackedStreams)) {
    if (!filter || entry.path.includes(filter)) {
      entry.socket.destroy()
      runtime.trackedStreams.delete(entry)
      dropped += 1
    }
  }
  return dropped
}

async function dispatchControlRoute(
  reqPath: string,
  body: Record<string, unknown>,
  runtime: ControlRuntime,
): Promise<{ readonly status: number; readonly payload: unknown }> {
  if (reqPath === "/latch") { runtime.latchTask(strField(body, "task")); return { status: 200, payload: { ok: true } } }
  if (reqPath === "/release") { runtime.releaseTask(strField(body, "task")); return { status: 200, payload: { ok: true } } }
  if (reqPath === "/advance-clock") return { status: 200, payload: { nowIso: runtime.advanceClockMs(Number(body.ms ?? 0)) } }
  if (reqPath === "/emit") return { status: 200, payload: await handleEmit(runtime, body) }
  if (reqPath === "/invoke-gateway") return { status: 200, payload: await handleInvokeGateway(runtime, body) }
  if (reqPath === "/gateway-requests") return { status: 200, payload: runtime.getGatewayRequests() }
  if (reqPath === "/drop-streams") return { status: 200, payload: { dropped: dropMatchingStreams(runtime, strField(body, "filter") || undefined) } }
  if (reqPath === "/digest") return { status: 200, payload: computeCatalogDigest(runtime.dbPath) }
  if (reqPath === "/reset") {
    runtime.clearLatches()
    runtime.resetClock()
    dropMatchingStreams(runtime)
    return { status: 200, payload: { ok: true } }
  }
  if (reqPath === "/enqueue-job") {
    const principal = await runtime.container.localPrincipal.getLocalPrincipal()
    const enqueued = await runtime.container.catalog.unitOfWork(
      { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: "ui-control" },
      async (tx) =>
        (
          await tx.jobs.enqueue({
            type: strField(body, "type", "test.noop"),
            idempotencyKey: strField(body, "idempotencyKey", `ui-${String(Date.now())}`),
            payloadJson: strField(body, "payloadJson", "{}"),
          })
        ).job,
    )
    return { status: 200, payload: { jobId: enqueued.id } }
  }
  return { status: 404, payload: { error: "unknown control path" } }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
  const text = Buffer.concat(chunks).toString("utf8").trim()
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

export async function startControlServer(
  port: number,
  runtime: ControlRuntime,
): Promise<{ readonly server: http.Server; readonly port: number; readonly url: string; readonly close: () => Promise<void> }> {
  let boundPort = port
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const reqPath = new URL(req.url ?? "/", `http://127.0.0.1:${String(boundPort)}`).pathname
        const result = await dispatchControlRoute(reqPath, await readJsonBody(req), runtime)
        res.writeHead(result.status, { "Content-Type": "application/json" })
        res.end(JSON.stringify(result.payload))
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      }
    })()
  })

  boundPort = await listenLoopback(server, port, "Control server")
  server.on("error", (err) => {
    console.error("Control server error:", err)
  })

  return {
    server,
    port: boundPort,
    url: `http://127.0.0.1:${String(boundPort)}`,
    close: () => closeHttpServer(server),
  }
}

export function createControlClient(controlUrl: string): ControlClient {
  const post = async <T>(reqPath: string, body: Record<string, unknown> = {}): Promise<T> => {
    const res = await fetch(`${controlUrl}${reqPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`Control ${reqPath} failed (${String(res.status)}): ${await res.text()}`)
    return (await res.json()) as T
  }

  return {
    latch: async (task) => { await post("/latch", { task }) },
    release: async (task) => { await post("/release", { task }) },
    advanceClock: (ms) => post<{ readonly nowIso: string }>("/advance-clock", { ms }),
    emit: (jobId, stage, detail) => post<{ readonly seq: number }>("/emit", { jobId, stage, detail }),
    enqueueJob: (input) => post<{ readonly jobId: string }>("/enqueue-job", input),
    invokeGateway: (task) => post<{ readonly ok: boolean; readonly model?: string; readonly error?: string }>("/invoke-gateway", { task }),
    gatewayRequests: () => post<{ readonly count: number; readonly tasks: readonly string[] }>("/gateway-requests"),
    dropStreams: (filter) => post<{ readonly dropped: number }>("/drop-streams", { filter }),
    digest: async () => {
      const raw = await post<{ readonly hash: string; readonly tables: Readonly<Record<string, string>>; readonly heldReservations: number }>("/digest")
      return {
        ...raw,
        changedFrom: (other: CatalogDigestSnapshot) =>
          Array.from(new Set([...Object.keys(raw.tables), ...Object.keys(other.tables)]))
            .filter((k) => raw.tables[k] !== other.tables[k])
            .toSorted(),
      }
    },
    reset: async () => { await post("/reset") },
  }
}
