import { spawn, type ChildProcess } from "node:child_process"
import { cpSync, mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { compose, type AppContainer } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { TEST_TOKEN } from "../ingest/helpers"
import { seedC6SyntheticCorpus } from "./c6-synthetic-corpus"
import { addSyntheticChatProofsToTempConfig } from "./helpers"

const BASE_ENV = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "1.00",
}

interface LineWaiter {
  readonly marker: string
  readonly resolve: () => void
}

interface SpawnedWorker {
  readonly child: ChildProcess
  readonly waitForLine: (marker: string, timeoutMs?: number) => Promise<void>
  readonly stopCleanly: () => Promise<void>
  readonly diagnostics: () => string
}

function notifyLineWaiters(waiters: LineWaiter[], line: string): void {
  for (let i = waiters.length - 1; i >= 0; i -= 1) {
    if (line.includes(waiters[i].marker)) {
      const [w] = waiters.splice(i, 1)
      w.resolve()
    }
  }
}

function spawnWorkerChild(env: Readonly<Record<string, string>>): SpawnedWorker {
  const script = path.join(process.cwd(), "tests/integration/chat/c6-worker-child.ts")
  const child = spawn(process.execPath, ["--import", "tsx", script], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const lines: string[] = []
  const stderrChunks: string[] = []
  const waiters: LineWaiter[] = []

  child.stdout.on("data", (buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (!line) continue
      lines.push(line)
      notifyLineWaiters(waiters, line)
    }
  })
  child.stderr.on("data", (buf: Buffer) => { stderrChunks.push(buf.toString("utf8")) })

  const diagnostics = (): string =>
    `pid=${String(child.pid ?? -1)} exit=${String(child.exitCode)} sig=${String(child.signalCode)} stdout=${lines.join("|")} stderr=${stderrChunks.join("").slice(0, 400)}`

  const waitForLine = (marker: string, timeoutMs = 15_000): Promise<void> => {
    if (lines.some((l) => l.includes(marker))) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for "${marker}"; ${diagnostics()}`))
      }, timeoutMs)
      waiters.push({ marker, resolve: () => { clearTimeout(timer); resolve() } })
    })
  }

  const stopCleanly = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise<void>((r) => { child.once("exit", () => { r() }) })
    child.kill("SIGTERM")
    const ok = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => { setTimeout(() => { r(false) }, 3_000) })])
    if (!ok) {
      child.kill("SIGKILL")
      await exited
    }
  }
  return { child, waitForLine, stopCleanly, diagnostics }
}

function isPidGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ESRCH") return true
    throw err
  }
}

async function readIncomingBody(req: http.IncomingMessage): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
  }
  if (chunks.length === 0) return undefined
  const combined = Buffer.concat(chunks)
  const out = new Uint8Array(combined.byteLength)
  out.set(combined)
  return out
}

async function pipeWebResponse(webRes: Response, res: http.ServerResponse): Promise<void> {
  const outHeaders: Record<string, string> = {}
  webRes.headers.forEach((v, k) => { outHeaders[k] = v })
  res.writeHead(webRes.status, outHeaders)
  if (!webRes.body) {
    res.end()
    return
  }
  const reader = webRes.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || res.destroyed) break
      res.write(value)
    }
  } finally {
    reader.releaseLock()
    if (!res.writableEnded) res.end()
  }
}

async function startLoopbackApiServer(container: AppContainer): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  let dispatch: ReturnType<typeof createV1Dispatcher> | null = null
  const server = http.createServer((req, res) => {
    void (async () => {
      const ac = new AbortController()
      res.once("close", () => { ac.abort() })
      const body = await readIncomingBody(req)
      const host = req.headers.host ?? "127.0.0.1"
      const webReq = new Request(`http://${host}${req.url ?? "/"}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        ...(body ? { body } : {}),
        signal: ac.signal,
      })
      if (!dispatch) {
        res.writeHead(503)
        res.end()
        return
      }
      await pipeWebResponse(await dispatch(webReq), res)
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { resolve() })
  })
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  dispatch = createV1Dispatcher({ routes: V1_ROUTES, container, port: String(port), getLocalToken: () => TEST_TOKEN })
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => { resolve() })
      }),
  }
}

function bearerHeaders(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { authorization: `Bearer ${TEST_TOKEN}`, ...extra }
}

async function prepareLiveFixture(root: string, leaseMs: string) {
  const dataRoot = path.join(root, "data")
  const cfgDir = path.join(root, "config")
  await prepareDataRoot(dataRoot, { migrationsDir: path.join(process.cwd(), "migrations") })
  cpSync(path.join(process.cwd(), "config"), cfgDir, { recursive: true })
  addSyntheticChatProofsToTempConfig(cfgDir, path.join(root, "eval", "runs"))
  const env = { CS_DATA_ROOT: dataRoot, CS_CONFIG_DIR: cfgDir, ...BASE_ENV, CS_JOB_LEASE_MS: leaseMs }
  const { config } = loadConfig(env)

  const setup = compose(config, {
    role: "worker",
    gatewayTransport: { send: () => Promise.reject(new Error("Setup must not call gateway")) },
  })
  const principal = await setup.localPrincipal.getLocalPrincipal()
  const corpus = await seedC6SyntheticCorpus({ container: setup, principal, writer: (setup.catalog as SqliteCatalogStore).writer })
  await setup.close()

  const webContainer = compose(config, {
    role: "web",
    gatewayTransport: { send: () => Promise.reject(new Error("Web host must not call gateway directly")) },
  })
  return { env, container: webContainer, principal, corpus }
}

interface TurnSnapshot {
  readonly id: string
  readonly state: string
  readonly retryOfTurnId: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly answer: { readonly sentences: readonly { readonly text: string | null }[] } | null
}

async function waitTurnTerminal(
  url: string,
  convId: string,
  opts: { readonly index: number; readonly worker: SpawnedWorker; readonly timeoutMs?: number },
): Promise<TurnSnapshot> {
  const deadline = Date.now() + (opts.timeoutMs ?? 25_000)
  let lastSummary = "none"
  while (Date.now() < deadline) {
    const d = (await (await fetch(`${url}/v1/conversations/${convId}`, { headers: bearerHeaders() })).json()) as {
      readonly activeTurnId: string | null
      readonly turns: readonly TurnSnapshot[]
    }
    const turn = d.turns[opts.index]
    lastSummary = turn ? `state=${turn.state} err=${turn.error?.code ?? "none"} active=${String(d.activeTurnId)}` : `turns=${String(d.turns.length)}`
    if (d.activeTurnId === null && turn) return turn
    await new Promise<void>((r) => { setTimeout(r, 100) })
  }
  throw new Error(`Timed out waiting for terminal turn[${String(opts.index)}]: ${lastSummary}; ${opts.worker.diagnostics()}`)
}

describe("C6 live OS worker kill and real >10s SSE disconnect recovery", () => {
  it(
    "A6 live process: SIGKILL worker child mid-turn, expire lease in wall-clock time, recover on fresh worker process, and complete Retry",
    async (ctx) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-sigkill-"))
      ctx.onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
      const { env, container, principal, corpus } = await prepareLiveFixture(root, "3000")
      ctx.onTestFinished(() => container.close())
      const api = await startLoopbackApiServer(container)
      ctx.onTestFinished(() => api.close())

      const cnvRes = await fetch(`${api.url}/v1/conversations`, {
        method: "POST",
        headers: bearerHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
        body: JSON.stringify({ sources: [{ documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId }] }),
      })
      expect(cnvRes.status).toBe(201)
      const cnv = (await cnvRes.json()) as { readonly id: string }

      const w1 = spawnWorkerChild({ ...env, C6_CHILD_MODE: "stall_for_kill", C6_DV_ID: corpus.docA.dvId, C6_TABLE_ITV: corpus.docA.tableItvId })
      try {
        await w1.waitForLine("WORKER_READY")
        const workerPid = w1.child.pid ?? 0
        expect(workerPid).toBeGreaterThan(0)

        const t1Res = await fetch(`${api.url}/v1/conversations/${cnv.id}/turns`, {
          method: "POST",
          headers: bearerHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
          body: JSON.stringify({ question: "What was 2023 Headline CPI?" }),
        })
        expect(t1Res.status).toBe(202)
        const t1 = (await t1Res.json()) as { readonly id: string }

        await w1.waitForLine("CLAIMED_AND_STALLED")
        const killed = new Promise<NodeJS.Signals | null>((resolve) => { w1.child.once("exit", (_code, sig) => { resolve(sig) }) })
        w1.child.kill("SIGKILL")
        expect(await killed).toBe("SIGKILL")
        expect(isPidGone(workerPid)).toBe(true)

        await new Promise<void>((r) => { setTimeout(r, 3_400) })

        const w2 = spawnWorkerChild({ ...env, CS_JOB_LEASE_MS: "10000", C6_CHILD_MODE: "complete", C6_DV_ID: corpus.docA.dvId, C6_TABLE_ITV: corpus.docA.tableItvId })
        try {
          await w2.waitForLine("WORKER_READY")
          const failedTurn = await waitTurnTerminal(api.url, cnv.id, { index: 0, worker: w2 })
          expect(failedTurn.state).toBe("failed")

          const retryRes = await fetch(`${api.url}/v1/conversations/${cnv.id}/turns`, {
            method: "POST",
            headers: bearerHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
            body: JSON.stringify({ question: "What was 2023 Headline CPI?", retryOfTurnId: t1.id }),
          })
          expect(retryRes.status).toBe(202)
          const retryTurn = await waitTurnTerminal(api.url, cnv.id, { index: 1, worker: w2 })
          expect(retryTurn.state, `err=${retryTurn.error?.code ?? "none"} ${retryTurn.error?.message ?? ""}`).toBe("completed")
          expect(retryTurn.retryOfTurnId).toBe(t1.id)
          expect(retryTurn.answer?.sentences[0]?.text).toContain("4.1%")

          const held = (container.catalog as SqliteCatalogStore).writer.readOnly((db) =>
            db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(principal.workspaceId),
          )
          expect(held).toHaveLength(0)
        } finally {
          await w2.stopCleanly()
        }
      } finally {
        await w1.stopCleanly()
      }
    },
    45_000,
  )

  it(
    "A6 live wall-clock: disconnecting observer SSE for >10 real seconds does not cancel JSON-created turn and reconnect resumes cleanly",
    async (ctx) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-sse10s-"))
      ctx.onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
      const { env, container, principal, corpus } = await prepareLiveFixture(root, "30000")
      ctx.onTestFinished(() => container.close())
      const api = await startLoopbackApiServer(container)
      ctx.onTestFinished(() => api.close())

      const cnv = (await (await fetch(`${api.url}/v1/conversations`, {
        method: "POST",
        headers: bearerHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }),
        body: JSON.stringify({ sources: [{ documentId: corpus.docA.docId, documentVersionId: corpus.docA.dvId }] }),
      })).json()) as { readonly id: string }

      const w = spawnWorkerChild({ ...env, C6_CHILD_MODE: "delay_11s", C6_DV_ID: corpus.docA.dvId, C6_TABLE_ITV: corpus.docA.tableItvId })
      try {
        await w.waitForLine("WORKER_READY")
        const tRes = await fetch(`${api.url}/v1/conversations/${cnv.id}/turns`, {
          method: "POST",
          headers: bearerHeaders({ "content-type": "application/json", accept: "application/json", "idempotency-key": crypto.randomUUID() }),
          body: JSON.stringify({ question: "What was 2023 Headline CPI?" }),
        })
        expect(tRes.status).toBe(202)
        const turn = (await tRes.json()) as { readonly askId: string }

        await w.waitForLine("PLAN_STARTED")
        const sseAbort = new AbortController()
        const sseRes = await fetch(`${api.url}/v1/asks/${turn.askId}/events`, {
          headers: bearerHeaders({ accept: "text/event-stream" }),
          signal: sseAbort.signal,
        })
        expect(sseRes.status).toBe(200)
        const disconnectedAt = Date.now()
        sseAbort.abort()

        await new Promise<void>((r) => { setTimeout(r, 10_300) })
        const reconnectRes = await fetch(`${api.url}/v1/asks/${turn.askId}/events`, {
          headers: bearerHeaders({ accept: "text/event-stream" }),
        })
        expect(reconnectRes.status).toBe(200)
        const resumedStream = await reconnectRes.text()
        expect(resumedStream).toContain("ask.completed")

        const doneTurn = await waitTurnTerminal(api.url, cnv.id, { index: 0, worker: w })
        expect(Date.now() - disconnectedAt).toBeGreaterThanOrEqual(10_000)
        expect(doneTurn.state).toBe("completed")
        expect(doneTurn.answer?.sentences[0]?.text).toContain("4.1%")

        const detail = (await (await fetch(`${api.url}/v1/conversations/${cnv.id}`, { headers: bearerHeaders() })).json()) as {
          readonly turns: readonly unknown[]
        }
        expect(detail.turns).toHaveLength(1)
        const held = (container.catalog as SqliteCatalogStore).writer.readOnly((db) =>
          db.prepare("select id from usage_reservation where workspace_id = ? and state = 'held'").all(principal.workspaceId),
        )
        expect(held).toHaveLength(0)
      } finally {
        await w.stopCleanly()
      }
    },
    45_000,
  )
})
