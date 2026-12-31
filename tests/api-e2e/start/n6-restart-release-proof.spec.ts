import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import net, { type AddressInfo } from "node:net"
import os from "node:os"
import * as path from "node:path"
import { crc32 } from "node:zlib"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { parsePngTextChunks } from "../../../core/domain/export/png-text"
import {
  buildPdf,
  SPANNING_TABLE_BBOX,
  spanningTablePage,
  VECTOR_CHART,
  VECTOR_CHART_BBOX,
  vectorChartPage,
} from "../../fixtures/stage2/pdfs"
import { createFixtureConfigDir, type FixtureConfigHandle } from "../../helpers/fixture-config"
import { spawnGuardedAsync } from "../../helpers/spawn"

const STARTUP_LIMIT_MS = 90_000
const RECOVERY_LIMIT_MS = 180_000
const EXPECTED_FIXTURE_BYTES = 2674
const EXPECTED_FIXTURE_SHA256 = "f424f29f308565d870631a6a40194bc877bd3ae5f32f75cd9cb880c1dc33bc9c"

const SESSION_URL_LINE_RE = /(http:\/\/127\.0\.0\.1:\d+\/auth\/local\?token=[0-9a-f]+)\r?\n/
const SESSION_URL_GLOBAL_RE = /http:\/\/127\.0\.0\.1:\d+\/auth\/local\?token=[0-9a-f]+/g
const COOKIE_TOKEN_RE = /cs_local_token=[0-9a-f]+/g

const SPANNING_TABLE_HEADERS = (
  JSON.parse(
    readFileSync(path.join(import.meta.dirname, "../../fixtures/stage2/recordings/header-spans.json"), "utf8"),
  ) as Record<string, unknown>
)["spanning-table"]

const CHART_HELPER_RESPONSE = {
  calls: [
    {
      name: "plot_line",
      arguments: {
        title: VECTOR_CHART.title,
        xAxis: { label: "Year", scale: "category" },
        yAxis: { label: "Growth", unit: "%", scale: "linear" },
        series: [
          { name: "Alpha", x: ["2020", "2021", "2022", "2023"], y: [5, 12.5, 20, 27.5] },
          { name: "Beta", x: ["2020", "2021", "2022", "2023"], y: [25, 15, 10, 7.5] },
        ],
      },
    },
  ],
}

const CHART_SECOND_READ_RESPONSE = { shape: "line", seriesCount: 2, yMin: 5, yMax: 27.5 }

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function redactSensitive(text: string): string {
  return text
    .replace(SESSION_URL_GLOBAL_RE, "http://127.0.0.1:<port>/auth/local?token=[REDACTED]")
    .replace(COOKIE_TOKEN_RE, "cs_local_token=[REDACTED]")
}

function boxFor(box: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }): readonly [number, number, number, number] {
  return [
    Math.round(box.y * 1000),
    Math.round(box.x * 1000),
    Math.round((box.y + box.h) * 1000),
    Math.round((box.x + box.w) * 1000),
  ]
}

function stage1ItemsForPage(pageIndex: number): readonly Record<string, unknown>[] {
  if (pageIndex === 0) {
    return [
      {
        kind: "chart",
        title: VECTOR_CHART.title,
        title_printed: true,
        summary: "Alpha and Beta output growth from 2020 to 2023",
        key_figures: ["5", "27.5"],
        box_2d: boxFor(VECTOR_CHART_BBOX),
      },
    ]
  }
  return [
    {
      kind: "table",
      title: "Table 1. Revenue by region",
      title_printed: true,
      summary: "Regional quarterly revenue in millions of dollars",
      key_figures: ["10.1", "18.6"],
      box_2d: boxFor(SPANNING_TABLE_BBOX),
    },
  ]
}

function extractImageUrlFromBody(body: { readonly messages?: readonly { readonly content?: unknown }[] }): string | null {
  for (const msg of body.messages ?? []) {
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content as readonly { readonly type?: string; readonly image_url?: { readonly url?: string } }[]) {
      if (part.type === "image_url" && typeof part.image_url?.url === "string") {
        return part.image_url.url
      }
    }
  }
  return null
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: () => string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(message())) }, Math.max(0, timeoutMs))
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (err: unknown) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))) },
    )
  })
}

function remainingMs(deadline: number, label: string): number {
  const left = deadline - Date.now()
  if (left <= 0) throw new Error(`Exceeded deadline before ${label}`)
  return left
}

function fetchWithDeadline(url: string, deadline: number, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(remainingMs(deadline, redactSensitive(url))) })
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => { resolve(port) })
    })
  })
}

function verifyPortReleased(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.once("error", reject)
    srv.listen(port, "127.0.0.1", () => {
      srv.close((err) => { if (err) reject(err); else resolve() })
    })
  })
}

interface ReplayCounts {
  readonly total: number
  readonly stage1: number
  readonly tableHeaders: number
  readonly chartHelper: number
  readonly chartSecondRead: number
  readonly embeddings: number
  readonly unexpected: readonly string[]
}

interface LoopbackReplayServer {
  readonly baseUrl: string
  readonly getRequestCount: () => number
  readonly getCounts: () => ReplayCounts
  readonly waitForPausedDetect: (timeoutMs: number) => Promise<void>
  readonly releasePaused: () => void
  readonly close: () => Promise<void>
}

interface ReplayRequestBody {
  readonly model?: string
  readonly input?: string | readonly string[]
  readonly messages?: readonly { readonly content?: unknown }[]
  readonly response_format?: { readonly json_schema?: { readonly name?: string } }
}

function recordExpectedStage1ImageHashes(pdfBytes: Uint8Array): ReadonlyMap<string, number> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-n6-hashes-"))
  try {
    const pdfPath = path.join(tmp, "fixture.pdf")
    writeFileSync(pdfPath, pdfBytes)
    execFileSync("pdftoppm", ["-r", "120", "-cropbox", "-jpeg", "-f", "1", "-l", "2", pdfPath, path.join(tmp, "page")])
    const files = readdirSync(tmp).filter((f) => f.endsWith(".jpg")).toSorted()
    if (files.length !== 2) throw new Error(`Expected 2 rendered fixture pages, got ${String(files.length)}`)
    const map = new Map<string, number>()
    files.forEach((f, idx) => {
      const b64 = readFileSync(path.join(tmp, f)).toString("base64")
      map.set(sha256Hex(`data:image/jpeg;base64,${b64}`), idx)
    })
    return map
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function sendJson(res: http.ServerResponse, payload: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" })
  res.end(JSON.stringify(payload))
}

function sendChatResponse(params: {
  readonly res: http.ServerResponse
  readonly reqId: number
  readonly body: ReplayRequestBody
  readonly content: unknown
}): void {
  sendJson(params.res, {
    id: `n6-replay-${String(params.reqId)}`,
    model: params.body.model ?? "google/gemini-2.5-flash-lite",
    provider: "local",
    choices: [{ message: { role: "assistant", content: JSON.stringify(params.content) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0 },
  })
}

function stage2ResponseForSchema(schemaName: string | undefined): { readonly kind: "tableHeaders" | "chartHelper" | "chartSecondRead"; readonly content: unknown } | null {
  if (schemaName === "table_header_spans") return { kind: "tableHeaders", content: SPANNING_TABLE_HEADERS }
  if (schemaName === "chart_helper_call") return { kind: "chartHelper", content: CHART_HELPER_RESPONSE }
  if (schemaName === "chart_second_read") return { kind: "chartSecondRead", content: CHART_SECOND_READ_RESPONSE }
  return null
}

function rejectUnexpectedReplay(state: { unexpected: string[] }, res: http.ServerResponse, reason: string): void {
  state.unexpected.push(reason)
  sendJson(res, { error: { message: `Unexpected replay request: ${reason}` } }, 400)
}

async function startLoopbackReplayServer(options: {
  readonly expectedPdfBytes: Uint8Array
  readonly pauseOnDetectCall?: number
}): Promise<LoopbackReplayServer> {
  const expectedPageByImageSha = recordExpectedStage1ImageHashes(options.expectedPdfBytes)
  const state = {
    reqCount: 0,
    detectCalls: 0,
    tableHeaders: 0,
    chartHelper: 0,
    chartSecondRead: 0,
    embeddings: 0,
    unexpected: [] as string[],
    pauseEnabled: options.pauseOnDetectCall !== undefined,
  }
  const heldResponses: http.ServerResponse[] = []

  let resolvePaused!: () => void
  const pausedPromise = new Promise<void>((resolve) => { resolvePaused = resolve })

  const handleStage1Detect = (body: ReplayRequestBody, res: http.ServerResponse): void => {
    const imgUrl = extractImageUrlFromBody(body)
    const pageIndex = imgUrl ? expectedPageByImageSha.get(sha256Hex(imgUrl)) : undefined
    if (pageIndex === undefined) {
      rejectUnexpectedReplay(state, res, "stage1_detections:unknown_page_image")
      return
    }
    state.detectCalls += 1
    if (state.pauseEnabled && state.detectCalls === options.pauseOnDetectCall) {
      state.pauseEnabled = false
      heldResponses.push(res)
      resolvePaused()
      return
    }
    sendChatResponse({ res, reqId: state.reqCount, body, content: { items: stage1ItemsForPage(pageIndex) } })
  }

  const dispatchReplay = (params: {
    readonly method: string
    readonly url: string
    readonly body: ReplayRequestBody
    readonly res: http.ServerResponse
  }): void => {
    const { method, url, body, res } = params
    state.reqCount += 1
    if (method !== "POST") {
      rejectUnexpectedReplay(state, res, `method:${method}:${url}`)
      return
    }
    if (url === "/v1/embeddings") {
      state.embeddings += 1
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? "")]
      sendJson(res, {
        model: body.model ?? "openai/text-embedding-3-small",
        data: inputs.map(() => ({ embedding: Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)) })),
        usage: { prompt_tokens: 10, cost: 0 },
      })
      return
    }
    if (url !== "/v1/chat/completions") {
      rejectUnexpectedReplay(state, res, `path:${url}`)
      return
    }
    const schemaName = body.response_format?.json_schema?.name
    const stage2 = stage2ResponseForSchema(schemaName)
    if (stage2) {
      state[stage2.kind] += 1
      sendChatResponse({ res, reqId: state.reqCount, body, content: stage2.content })
      return
    }
    if (schemaName === "stage1_detections") {
      handleStage1Detect(body, res)
      return
    }
    rejectUnexpectedReplay(state, res, `schema:${String(schemaName)}`)
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      let body: ReplayRequestBody
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ReplayRequestBody
      } catch {
        rejectUnexpectedReplay(state, res, `invalid_json:${req.url ?? ""}`)
        return
      }
      dispatchReplay({ method: req.method ?? "", url: req.url ?? "", body, res })
    })
  })

  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
  const port = (server.address() as AddressInfo).port

  const releasePaused = (): void => {
    while (heldResponses.length > 0) {
      const held = heldResponses.pop()
      if (held && !held.destroyed) held.destroy()
    }
  }

  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    getRequestCount: () => state.reqCount,
    getCounts: () => ({
      total: state.reqCount,
      stage1: state.detectCalls,
      tableHeaders: state.tableHeaders,
      chartHelper: state.chartHelper,
      chartSecondRead: state.chartSecondRead,
      embeddings: state.embeddings,
      unexpected: [...state.unexpected],
    }),
    waitForPausedDetect: (timeoutMs) => withTimeout(pausedPromise, timeoutMs, () => "Timed out waiting for paused mid-import replay call"),
    releasePaused,
    close: () => {
      releasePaused()
      return new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

interface ProcessHandle {
  readonly port: number | null
  readonly baseUrl: string | null
  readonly waitForTokenUrl: (timeoutMs: number) => Promise<string>
  readonly stopWithSigterm: (timeoutMs?: number) => Promise<number | null>
  readonly killProcessGroup: () => Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
  readonly cleanup: () => Promise<void>
  readonly stderr: () => string
}

function createStage2ConfigDir(): FixtureConfigHandle {
  const fixturesRoot = path.join(import.meta.dirname, "../../fixtures")
  const handle = createFixtureConfigDir({ fixtureDirs: [path.join(fixturesRoot, "routes-stage2")] })
  mkdirSync(path.join(handle.configDir, "extraction"), { recursive: true })
  copyFileSync(
    path.join(fixturesRoot, "stage2/selection.json"),
    path.join(handle.configDir, "extraction/selection.json"),
  )
  return handle
}

function startExhibitProcess(options: {
  readonly role: "all" | "web" | "worker"
  readonly dataRoot: string
  readonly configDir: string
  readonly port?: number
  readonly modelBaseUrl?: string
  readonly detached?: boolean
}): ProcessHandle {
  const cliBin = path.resolve(process.cwd(), "bin/chart-search")
  const env: NodeJS.ProcessEnv = { ...process.env, CS_DATA_ROOT: options.dataRoot, CS_CONFIG_DIR: options.configDir }
  delete env.OPENROUTER_API_KEY
  if (options.modelBaseUrl) env.CS_MODEL_BASE_URL = options.modelBaseUrl

  const args = ["start", "--role", options.role]
  if (options.port !== undefined) args.push("--host", "127.0.0.1", "--port", String(options.port))

  const child = spawnGuardedAsync(cliBin, args, {
    cwd: process.cwd(),
    env,
    detached: options.detached === true,
    stdio: ["ignore", "pipe", "pipe"],
  })

  let stdout = ""
  let stderr = ""
  const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code, signal) => { resolve({ code, signal }) })
  })
  let resolveTokenUrl!: (url: string) => void
  const tokenUrlPromise = new Promise<string>((resolve) => { resolveTokenUrl = resolve })

  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
    const match = SESSION_URL_LINE_RE.exec(stdout)
    if (match) resolveTokenUrl(match[1])
  })
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8") })

  const killGroupOrChild = (sig: NodeJS.Signals): void => {
    if (child.exitCode !== null || child.signalCode !== null) return
    if (options.detached && child.pid) {
      try { process.kill(-child.pid, sig); return } catch { /* fall through */ }
    }
    child.kill(sig)
  }

  return {
    port: options.port ?? null,
    baseUrl: options.port === undefined ? null : `http://127.0.0.1:${String(options.port)}`,
    waitForTokenUrl: (timeoutMs) =>
      withTimeout(
        Promise.race([
          tokenUrlPromise,
          exitPromise.then(({ code, signal }) => {
            throw new Error(`Process (${options.role}) exited before token URL (code=${String(code)}, signal=${String(signal)}). stderr=${redactSensitive(stderr)}`)
          }),
        ]),
        timeoutMs,
        () => `No token URL printed for ${options.role}. stderr=${redactSensitive(stderr)}`,
      ),
    stopWithSigterm: async (timeoutMs = 20_000) => {
      child.kill("SIGTERM")
      const { code } = await withTimeout(exitPromise, timeoutMs, () => `Timed out stopping ${options.role}: stderr=${redactSensitive(stderr)}`)
      return code
    },
    killProcessGroup: async () => {
      killGroupOrChild("SIGKILL")
      return withTimeout(exitPromise, 10_000, () => `Timed out killing ${options.role}`)
    },
    cleanup: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        killGroupOrChild("SIGKILL")
        await exitPromise.catch(() => null)
      }
    },
    stderr: () => redactSensitive(stderr),
  }
}

async function exchangeTokenForCookie(tokenUrl: string, deadline: number): Promise<string> {
  const authRes = await fetchWithDeadline(tokenUrl, deadline, { redirect: "manual" })
  expect(authRes.status).toBe(303)
  expect(authRes.headers.get("location")).toBe("/")
  const setCookie = authRes.headers.get("set-cookie") ?? ""
  expect(setCookie.split(";").some((p) => p.trim().toLowerCase() === "httponly")).toBe(true)
  const cookiePair = setCookie.split(";")[0]?.trim() ?? ""
  expect(/^cs_local_token=[0-9a-f]+$/.test(cookiePair)).toBe(true)
  return cookiePair
}

async function uploadPdf(params: {
  readonly baseUrl: string
  readonly cookie: string
  readonly filename: string
  readonly bytes: Uint8Array
  readonly idempotencyKey: string
  readonly deadline: number
}): Promise<void> {
  const createRes = await fetchWithDeadline(`${params.baseUrl}/v1/uploads`, params.deadline, {
    method: "POST",
    headers: { Cookie: params.cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ filename: params.filename, bytes: params.bytes.byteLength, sha256: sha256Hex(params.bytes) }),
  })
  expect(createRes.status).toBe(201)
  const created = (await createRes.json()) as { readonly id: string; readonly uploadUrl: string }

  const putRes = await fetchWithDeadline(`${params.baseUrl}${created.uploadUrl}`, params.deadline, {
    method: "PUT",
    headers: { Cookie: params.cookie, "Content-Type": "application/pdf" },
    body: Buffer.from(params.bytes),
  })
  expect(putRes.status).toBe(200)

  const completeRes = await fetchWithDeadline(`${params.baseUrl}/v1/uploads/${created.id}/complete`, params.deadline, {
    method: "POST",
    headers: { Cookie: params.cookie, "Content-Type": "application/json", "Idempotency-Key": params.idempotencyKey },
    body: JSON.stringify({}),
  })
  expect(completeRes.status).toBe(202)
}

interface ItemSourcePayload {
  readonly itemId: string
  readonly itemVersionId: string
  readonly documentId: string
  readonly documentVersionId: string
  readonly pageNo: number
  readonly bbox: { readonly x: number; readonly y: number; readonly w: number; readonly h: number } | null
  readonly cropUrl: string
  readonly pageUrl: string | null
  readonly pdfUrl: string
}

interface ItemCitationPayload {
  readonly text: string
  readonly fields: { readonly itemVersionId: string; readonly pageNo: number; readonly itemTitle: string }
}

interface CapturedItemSnapshot {
  readonly itemId: string
  readonly itemVersionId: string
  readonly kind: string
  readonly title: string
  readonly pageNo: number
  readonly source: ItemSourcePayload
  readonly citation: ItemCitationPayload
  readonly cropBytes: Buffer
  readonly exportPngBytes: Buffer
  readonly pageBytes: Buffer
  readonly pdfBytes: Buffer
}

interface CapturedCorpusSnapshot {
  readonly docId: string
  readonly publishedVersionId: string
  readonly libraryCount: number
  readonly trashCount: number
  readonly itemCount: number
  readonly versions: unknown
  readonly items: readonly CapturedItemSnapshot[]
}

async function waitForJobsSettled(params: {
  readonly baseUrl: string
  readonly cookie: string
  readonly deadline: number
  readonly requireReadyDoc?: boolean
}): Promise<void> {
  let lastState = ""
  while (Date.now() < params.deadline) {
    const [jobsRes, libRes] = await Promise.all([
      fetchWithDeadline(`${params.baseUrl}/v1/jobs?limit=100`, params.deadline, { headers: { Cookie: params.cookie } }),
      fetchWithDeadline(`${params.baseUrl}/v1/library`, params.deadline, { headers: { Cookie: params.cookie } }),
    ])
    const jobs = ((await jobsRes.json()) as { readonly data: readonly { readonly id: string; readonly state: string; readonly type: string; readonly runAfter?: string }[] }).data
    const docs = ((await libRes.json()) as { readonly data: readonly { readonly id: string; readonly displayState: string; readonly publishedVersionId: string | null }[] }).data
    const failed = jobs.filter((j) => j.state === "failed" || j.state === "dead")
    if (failed.length > 0) throw new Error(`Unexpected failed jobs: ${JSON.stringify(failed)}`)
    const active = jobs.filter((j) => j.state === "queued" || j.state === "leased")
    const docReady = !params.requireReadyDoc || (docs.length === 1 && docs[0].displayState === "ready" && docs[0].publishedVersionId !== null)
    lastState = JSON.stringify({ active, docs })
    if (active.length === 0 && docReady) return
    await new Promise((r) => { setTimeout(r, 200) })
  }
  throw new Error(`Timed out waiting for jobs to settle: ${lastState}`)
}

async function keywordSearch(params: {
  readonly baseUrl: string
  readonly cookie: string
  readonly query: string
  readonly deadline: number
}): Promise<readonly { readonly itemId: string; readonly itemVersionId: string; readonly documentVersionId: string; readonly kind: string; readonly title: string }[]> {
  const res = await fetchWithDeadline(
    `${params.baseUrl}/v1/search?q=${encodeURIComponent(params.query)}&mode=keyword`,
    params.deadline,
    { headers: { Cookie: params.cookie } },
  )
  expect(res.status).toBe(200)
  return ((await res.json()) as { readonly data: readonly { readonly itemId: string; readonly itemVersionId: string; readonly documentVersionId: string; readonly kind: string; readonly title: string }[] }).data
}

async function captureCorpusSnapshot(params: {
  readonly baseUrl: string
  readonly cookie: string
  readonly expectedPdfBytes: Uint8Array
  readonly deadline: number
}): Promise<CapturedCorpusSnapshot> {
  const uncached = { Cookie: params.cookie, "Cache-Control": "no-cache", Pragma: "no-cache" }
  const [libBody, trashBody] = await Promise.all([
    fetchWithDeadline(`${params.baseUrl}/v1/library`, params.deadline, { headers: { Cookie: params.cookie } }).then((r) => r.json()) as Promise<{
      readonly data: readonly { readonly id: string; readonly publishedVersionId: string | null; readonly itemCount: number; readonly displayState: string }[]
    }>,
    fetchWithDeadline(`${params.baseUrl}/v1/library?trash=true`, params.deadline, { headers: { Cookie: params.cookie } }).then((r) => r.json()) as Promise<{
      readonly data: readonly { readonly id: string }[]
    }>,
  ])
  expect(libBody.data).toHaveLength(1)
  const doc = libBody.data[0]
  expect(doc.publishedVersionId).toBeTruthy()
  expect(doc.displayState).toBe("ready")
  const docId = doc.id
  const publishedVersionId = doc.publishedVersionId ?? ""

  const [versions, itemsBody] = await Promise.all([
    fetchWithDeadline(`${params.baseUrl}/v1/documents/${docId}/versions`, params.deadline, { headers: { Cookie: params.cookie } }).then((r) => r.json()),
    fetchWithDeadline(`${params.baseUrl}/v1/items?documentId=${docId}`, params.deadline, { headers: { Cookie: params.cookie } }).then((r) => r.json()) as Promise<{
      readonly data: readonly { readonly itemId: string; readonly itemVersionId: string; readonly kind: string; readonly title: string; readonly pageNo: number }[]
    }>,
  ])
  const sortedItems = [...itemsBody.data].toSorted((a, b) => a.pageNo - b.pageNo)
  expect(sortedItems).toHaveLength(2)

  const capturedItems: CapturedItemSnapshot[] = []
  for (const item of sortedItems) {
    const [sourceRes, citRes] = await Promise.all([
      fetchWithDeadline(`${params.baseUrl}/v1/items/${item.itemId}/source?version=${item.itemVersionId}`, params.deadline, { headers: { Cookie: params.cookie } }),
      fetchWithDeadline(`${params.baseUrl}/v1/items/${item.itemId}/citation?version=${item.itemVersionId}`, params.deadline, { headers: { Cookie: params.cookie } }),
    ])
    expect(sourceRes.status).toBe(200)
    expect(citRes.status).toBe(200)
    const source = (await sourceRes.json()) as ItemSourcePayload
    const citation = (await citRes.json()) as ItemCitationPayload
    expect(source.itemVersionId).toBe(item.itemVersionId)
    expect(source.documentVersionId).toBe(publishedVersionId)
    expect(source.pageNo).toBe(item.pageNo)
    expect(source.bbox).not.toBeNull()
    expect(source.pageUrl).toBeTruthy()
    expect(source.pdfUrl).toBe(`/v1/documents/${docId}/versions/${publishedVersionId}/pdf`)
    expect(citation.fields.itemVersionId).toBe(item.itemVersionId)
    expect(citation.fields.pageNo).toBe(item.pageNo)
    expect(citation.text).toContain(item.title)

    const [cropRes, exportRes, pageRes, pdfRes] = await Promise.all([
      fetchWithDeadline(`${params.baseUrl}${source.cropUrl}`, params.deadline, { headers: uncached }),
      fetchWithDeadline(`${params.baseUrl}/v1/items/${item.itemId}/export?format=png&view=crop&version=${item.itemVersionId}`, params.deadline, { headers: uncached }),
      fetchWithDeadline(`${params.baseUrl}${source.pageUrl ?? ""}`, params.deadline, { headers: uncached }),
      fetchWithDeadline(`${params.baseUrl}${source.pdfUrl}`, params.deadline, { headers: uncached }),
    ])
    expect(cropRes.status).toBe(200)
    expect(exportRes.status).toBe(200)
    expect(exportRes.headers.get("content-type") ?? "").toContain("image/png")
    expect(exportRes.headers.get("content-disposition") ?? "").toMatch(/\.png"/)
    expect(pageRes.status).toBe(200)
    expect(pdfRes.status).toBe(200)
    expect(pdfRes.headers.get("content-type") ?? "").toContain("application/pdf")

    const [cropBytes, exportPngBytes, pageBytes, pdfBytes] = await Promise.all([
      cropRes.arrayBuffer().then((b) => Buffer.from(b)),
      exportRes.arrayBuffer().then((b) => Buffer.from(b)),
      pageRes.arrayBuffer().then((b) => Buffer.from(b)),
      pdfRes.arrayBuffer().then((b) => Buffer.from(b)),
    ])
    expect(cropBytes.byteLength).toBeGreaterThan(0)
    expect(pageBytes.byteLength).toBeGreaterThan(0)
    expect(Buffer.compare(pdfBytes, Buffer.from(params.expectedPdfBytes))).toBe(0)

    const chunks = parsePngTextChunks(new Uint8Array(exportPngBytes), (b) => crc32(b))
    expect(chunks.find((c) => c.keyword === "Citation")?.text).toBe(citation.text)
    expect(chunks.find((c) => c.keyword === "ItemVersion")?.text).toBe(item.itemVersionId)

    capturedItems.push({
      itemId: item.itemId,
      itemVersionId: item.itemVersionId,
      kind: item.kind,
      title: item.title,
      pageNo: item.pageNo,
      source,
      citation,
      cropBytes,
      exportPngBytes,
      pageBytes,
      pdfBytes,
    })
  }

  return {
    docId,
    publishedVersionId,
    libraryCount: libBody.data.length,
    trashCount: trashBody.data.length,
    itemCount: doc.itemCount,
    versions,
    items: capturedItems,
  }
}

async function assertUncachedAssetsDenied(params: {
  readonly baseUrl: string
  readonly cookie: string
  readonly items: readonly CapturedItemSnapshot[]
  readonly deadline: number
}): Promise<void> {
  const uncached = { Cookie: params.cookie, "Cache-Control": "no-cache", Pragma: "no-cache" }
  const urls = params.items.flatMap((item) => [
    item.source.cropUrl,
    `/v1/items/${item.itemId}/export?format=png&view=crop&version=${item.itemVersionId}`,
    item.source.pageUrl ?? "",
    item.source.pdfUrl,
  ])
  for (const url of urls) {
    const denied = await fetchWithDeadline(`${params.baseUrl}${url}`, params.deadline, { headers: uncached })
    expect(denied.status, `trashed ${url}`).toBe(404)
    expect(denied.headers.get("content-type") ?? "").toContain("application/problem+json")
    const bodyText = await denied.text()
    expect(bodyText.includes("%PDF-")).toBe(false)
    expect(bodyText.includes("\u0089PNG")).toBe(false)
  }
}

function assertSnapshotEqual(actual: CapturedCorpusSnapshot, expected: CapturedCorpusSnapshot): void {
  expect(actual.docId).toBe(expected.docId)
  expect(actual.publishedVersionId).toBe(expected.publishedVersionId)
  expect(actual.libraryCount).toBe(expected.libraryCount)
  expect(actual.trashCount).toBe(expected.trashCount)
  expect(actual.itemCount).toBe(expected.itemCount)
  expect(actual.versions).toEqual(expected.versions)
  expect(actual.items).toHaveLength(expected.items.length)
  for (let i = 0; i < expected.items.length; i += 1) {
    const a = actual.items[i]
    const e = expected.items[i]
    expect(a.itemId).toBe(e.itemId)
    expect(a.itemVersionId).toBe(e.itemVersionId)
    expect(a.kind).toBe(e.kind)
    expect(a.title).toBe(e.title)
    expect(a.pageNo).toBe(e.pageNo)
    expect(a.source).toEqual(e.source)
    expect(a.citation).toEqual(e.citation)
    expect(Buffer.compare(a.cropBytes, e.cropBytes)).toBe(0)
    expect(Buffer.compare(a.exportPngBytes, e.exportPngBytes)).toBe(0)
    expect(Buffer.compare(a.pageBytes, e.pageBytes)).toBe(0)
    expect(Buffer.compare(a.pdfBytes, e.pdfBytes)).toBe(0)
  }
}

function querySingleCount(dbPath: string, sql: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true })
  try {
    return (db.prepare(sql).get() as { readonly c: number }).c
  } finally {
    db.close()
  }
}

describe("N6 restart and release proof", () => {
  it("unseeded end-to-end journey through upload, search, verification, reuse, trash, restore and 90s full restart preserves exact IDs, counts, versions, source links and crop bytes with zero external egress", async () => {
    const pdf = buildPdf([vectorChartPage(), spanningTablePage()])
    expect(pdf.byteLength).toBe(EXPECTED_FIXTURE_BYTES)
    expect(sha256Hex(pdf)).toBe(EXPECTED_FIXTURE_SHA256)

    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-n6-journey-"))
    const cfg = createStage2ConfigDir()
    const replay = await startLoopbackReplayServer({ expectedPdfBytes: pdf })

    let boot1State!: {
      readonly baseline: CapturedCorpusSnapshot
      readonly replayAfterIngest: number
      readonly ingestJobsBeforeTrash: number
    }

    try {
      // Boot 1: unseeded root -> upload -> search -> verify -> reuse -> trash -> restore -> clean SIGTERM
      const port1 = await getFreePort()
      const startupDeadline1 = Date.now() + STARTUP_LIMIT_MS
      const sup1 = startExhibitProcess({ role: "all", dataRoot: tmp, configDir: cfg.configDir, port: port1, modelBaseUrl: replay.baseUrl })
      try {
        const cookie = await exchangeTokenForCookie(
          await sup1.waitForTokenUrl(remainingMs(startupDeadline1, "boot 1 token URL")),
          startupDeadline1,
        )
        const baseUrl = sup1.baseUrl ?? ""
        const homeHtml = await (await fetchWithDeadline(`${baseUrl}/`, startupDeadline1, { headers: { Cookie: cookie } })).text()
        expect(homeHtml).toContain('data-testid="empty-library"')
        expect(homeHtml).toMatch(/<a[^>]*href="\/sources"[^>]*>Add PDFs<\/a>/)
        expect(Date.now()).toBeLessThan(startupDeadline1)

        const journeyDeadline = Date.now() + 120_000
        await uploadPdf({ baseUrl, cookie, filename: "n6-two-page.pdf", bytes: pdf, idempotencyKey: "n6-e2e-upload-000001", deadline: journeyDeadline })
        await waitForJobsSettled({ baseUrl, cookie, deadline: journeyDeadline, requireReadyDoc: true })

        const replayAfterIngest = replay.getRequestCount()
        expect(replay.getCounts()).toEqual({
          total: 4,
          stage1: 2,
          tableHeaders: 1,
          chartHelper: 0,
          chartSecondRead: 0,
          embeddings: 1,
          unexpected: [],
        })

        // Keyword search (zero replay/gateway calls)
        const chartHits = await keywordSearch({ baseUrl, cookie, query: "Output growth", deadline: journeyDeadline })
        const tableHits = await keywordSearch({ baseUrl, cookie, query: "Revenue by region", deadline: journeyDeadline })
        expect(chartHits.map((h) => h.title)).toEqual([VECTOR_CHART.title])
        expect(tableHits.map((h) => h.title)).toEqual(["Table 1. Revenue by region"])
        expect(replay.getRequestCount()).toBe(replayAfterIngest)

        // Verification & Reuse snapshot across both pages
        const baseline = await captureCorpusSnapshot({ baseUrl, cookie, expectedPdfBytes: pdf, deadline: journeyDeadline })
        expect(baseline.items.map((i) => ({ kind: i.kind, title: i.title, pageNo: i.pageNo }))).toEqual([
          { kind: "chart", title: VECTOR_CHART.title, pageNo: 1 },
          { kind: "table", title: "Table 1. Revenue by region", pageNo: 2 },
        ])
        expect(querySingleCount(path.join(tmp, "catalog.db"), "select count(*) as c from observation")).toBe(8)
        expect(querySingleCount(path.join(tmp, "catalog.db"), "select count(*) as c from table_cell")).toBeGreaterThanOrEqual(20)

        const jobsBeforeTrash = ((await (await fetchWithDeadline(`${baseUrl}/v1/jobs?limit=100`, journeyDeadline, { headers: { Cookie: cookie } })).json()) as {
          readonly data: readonly { readonly type: string }[]
        }).data
        const ingestJobsBeforeTrash = jobsBeforeTrash.filter((j) => j.type.startsWith("ingest.")).length
        boot1State = { baseline, replayAfterIngest, ingestJobsBeforeTrash }

        // Trash (never purge) -> absent from search, uncached crop/export/page/PDF denied with no binary content
        const delRes = await fetchWithDeadline(`${baseUrl}/v1/documents/${baseline.docId}`, journeyDeadline, {
          method: "DELETE",
          headers: { Cookie: cookie },
        })
        expect(delRes.status).toBe(202)
        expect(((await delRes.json()) as { readonly purgeJobId: string | null }).purgeJobId).toBeNull()

        expect(((await (await fetchWithDeadline(`${baseUrl}/v1/library`, journeyDeadline, { headers: { Cookie: cookie } })).json()) as { data: unknown[] }).data).toEqual([])
        expect(((await (await fetchWithDeadline(`${baseUrl}/v1/library?trash=true`, journeyDeadline, { headers: { Cookie: cookie } })).json()) as { data: { id: string }[] }).data.map((d) => d.id)).toEqual([baseline.docId])
        expect(await keywordSearch({ baseUrl, cookie, query: "Output growth", deadline: journeyDeadline })).toEqual([])
        expect(await keywordSearch({ baseUrl, cookie, query: "Revenue by region", deadline: journeyDeadline })).toEqual([])
        await assertUncachedAssetsDenied({ baseUrl, cookie, items: baseline.items, deadline: journeyDeadline })

        // Restore -> identical IDs, counts, versions, source links, crop bytes, no re-ingestion, 0 replay calls
        const restoreRes = await fetchWithDeadline(`${baseUrl}/v1/documents/${baseline.docId}:restore`, journeyDeadline, {
          method: "POST",
          headers: { Cookie: cookie },
        })
        expect(restoreRes.status).toBe(200)
        await waitForJobsSettled({ baseUrl, cookie, deadline: journeyDeadline, requireReadyDoc: true })

        const afterRestore = await captureCorpusSnapshot({ baseUrl, cookie, expectedPdfBytes: pdf, deadline: journeyDeadline })
        assertSnapshotEqual(afterRestore, baseline)
        expect((await keywordSearch({ baseUrl, cookie, query: "Output growth", deadline: journeyDeadline })).map((h) => h.itemVersionId)).toEqual([baseline.items[0].itemVersionId])
        expect((await keywordSearch({ baseUrl, cookie, query: "Revenue by region", deadline: journeyDeadline })).map((h) => h.itemVersionId)).toEqual([baseline.items[1].itemVersionId])

        const jobsAfterRestore = ((await (await fetchWithDeadline(`${baseUrl}/v1/jobs?limit=100`, journeyDeadline, { headers: { Cookie: cookie } })).json()) as {
          readonly data: readonly { readonly type: string }[]
        }).data
        expect(jobsAfterRestore.filter((j) => j.type.startsWith("ingest.")).length).toBe(ingestJobsBeforeTrash)
        expect(jobsAfterRestore.filter((j) => j.type === "deletion.purge")).toHaveLength(0)
        expect(replay.getRequestCount()).toBe(replayAfterIngest)

        expect(await sup1.stopWithSigterm(20_000), `boot 1 stderr: ${sup1.stderr()}`).toBe(0)
        await expect(verifyPortReleased(port1)).resolves.toBeUndefined()
      } finally {
        await sup1.cleanup()
      }

      // Boot 2: full process restart within 90-second startup limit -> compare every ID, count, version, link, and byte
      const port2 = await getFreePort()
      const startupDeadline2 = Date.now() + STARTUP_LIMIT_MS
      const sup2 = startExhibitProcess({ role: "all", dataRoot: tmp, configDir: cfg.configDir, port: port2, modelBaseUrl: replay.baseUrl })
      try {
        const cookie = await exchangeTokenForCookie(
          await sup2.waitForTokenUrl(remainingMs(startupDeadline2, "boot 2 token URL")),
          startupDeadline2,
        )
        const baseUrl = sup2.baseUrl ?? ""

        const afterRestart = await captureCorpusSnapshot({ baseUrl, cookie, expectedPdfBytes: pdf, deadline: startupDeadline2 })
        assertSnapshotEqual(afterRestart, boot1State.baseline)
        expect((await keywordSearch({ baseUrl, cookie, query: "Output growth", deadline: startupDeadline2 })).map((h) => h.itemVersionId)).toEqual([boot1State.baseline.items[0].itemVersionId])
        expect((await keywordSearch({ baseUrl, cookie, query: "Revenue by region", deadline: startupDeadline2 })).map((h) => h.itemVersionId)).toEqual([boot1State.baseline.items[1].itemVersionId])

        const jobsAfterRestart = ((await (await fetchWithDeadline(`${baseUrl}/v1/jobs?limit=100`, startupDeadline2, { headers: { Cookie: cookie } })).json()) as {
          readonly data: readonly { readonly type: string; readonly state: string }[]
        }).data
        expect(jobsAfterRestart.filter((j) => j.type.startsWith("ingest.")).length).toBe(boot1State.ingestJobsBeforeTrash)
        expect(jobsAfterRestart.filter((j) => j.type === "deletion.purge")).toHaveLength(0)
        expect(jobsAfterRestart.filter((j) => j.state === "queued" || j.state === "leased")).toHaveLength(0)
        expect(replay.getRequestCount()).toBe(boot1State.replayAfterIngest)
        expect(Date.now()).toBeLessThan(startupDeadline2)

        expect(await sup2.stopWithSigterm(20_000), `boot 2 stderr: ${sup2.stderr()}`).toBe(0)
        await expect(verifyPortReleased(port2)).resolves.toBeUndefined()
      } finally {
        await sup2.cleanup()
      }
    } finally {
      await replay.close()
      cfg.cleanup()
      if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true })
    }
  }, 240_000)

  it("interrupting only the disposable test worker mid-import leaves DB/storage intact and recovers within 180s with 2 pages, 1 version, 1 chart, 1 table, 0 leftovers and 0 duplicates", async () => {
    const pdf = buildPdf([vectorChartPage(), spanningTablePage()])
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-n6-interrupt-"))
    const cfg = createStage2ConfigDir()
    const replay = await startLoopbackReplayServer({ expectedPdfBytes: pdf, pauseOnDetectCall: 2 })

    const port = await getFreePort()
    const web = startExhibitProcess({ role: "web", dataRoot: tmp, configDir: cfg.configDir, port, modelBaseUrl: replay.baseUrl })
    let worker1: ProcessHandle | null = null
    let worker2: ProcessHandle | null = null

    try {
      const startupDeadline = Date.now() + STARTUP_LIMIT_MS
      const cookie = await exchangeTokenForCookie(
        await web.waitForTokenUrl(remainingMs(startupDeadline, "web token URL")),
        startupDeadline,
      )
      const baseUrl = web.baseUrl ?? ""

      // Start disposable Worker #1 (detached process group so SIGKILL interrupts ONLY Worker #1)
      worker1 = startExhibitProcess({ role: "worker", dataRoot: tmp, configDir: cfg.configDir, modelBaseUrl: replay.baseUrl, detached: true })

      await uploadPdf({
        baseUrl,
        cookie,
        filename: "n6-interrupted.pdf",
        bytes: pdf,
        idempotencyKey: "n6-interrupt-upload-0001",
        deadline: Date.now() + 30_000,
      })

      // Wait until Worker #1 is actively mid-import (page 1 detected, page 2 request held in flight)
      await replay.waitForPausedDetect(45_000)

      // Kill ONLY disposable Worker #1 mid-import, leaving web server and DB/storage untouched
      const interruptedAt = Date.now()
      await worker1.killProcessGroup()
      replay.releasePaused()

      const dbPath = path.join(tmp, "catalog.db")
      expect(querySingleCount(dbPath, "select count(*) as c from job where type = 'ingest.extract_version' and state = 'leased'")).toBe(1)
      expect(querySingleCount(dbPath, "select count(*) as c from document_version where state = 'published'")).toBe(0)
      const meDuringOutage = await fetch(`${baseUrl}/v1/me`, { headers: { Cookie: cookie } })
      expect(meDuringOutage.status).toBe(200)

      // Start replacement disposable Worker #2 and verify full recovery within the 180-second limit
      worker2 = startExhibitProcess({ role: "worker", dataRoot: tmp, configDir: cfg.configDir, modelBaseUrl: replay.baseUrl, detached: true })
      const recoveryDeadline = interruptedAt + RECOVERY_LIMIT_MS
      await waitForJobsSettled({ baseUrl, cookie, deadline: recoveryDeadline, requireReadyDoc: true })

      const elapsedMs = Date.now() - interruptedAt
      expect(elapsedMs).toBeLessThan(RECOVERY_LIMIT_MS)

      // Verify exact DB counts: 1 doc, 1 version, 2 ok pages, 1 chart + 1 table, 0 duplicates, 0 active/failed leftovers
      expect(querySingleCount(dbPath, "select count(*) as c from document")).toBe(1)
      expect(querySingleCount(dbPath, "select count(*) as c from document_version")).toBe(1)
      expect(querySingleCount(dbPath, "select count(*) as c from document_version where state = 'published'")).toBe(1)
      expect(querySingleCount(dbPath, "select count(*) as c from page where status = 'ok'")).toBe(2)
      expect(querySingleCount(dbPath, "select count(*) as c from item")).toBe(2)
      expect(querySingleCount(dbPath, "select count(*) as c from item_version where status = 'live'")).toBe(2)
      expect(querySingleCount(dbPath, "select count(*) as c from job where state in ('queued', 'leased', 'failed', 'dead')")).toBe(0)
      expect(querySingleCount(dbPath, "select count(*) as c from job where type = 'ingest.extract_version' and state = 'succeeded' and attempts >= 2")).toBe(1)
      expect(querySingleCount(dbPath, "select count(*) as c from observation")).toBe(8)
      expect(querySingleCount(dbPath, "select count(*) as c from table_cell")).toBeGreaterThanOrEqual(20)

      // Verify recovered corpus through the untouched web server and exact strict replay counts
      expect(replay.getCounts()).toEqual({
        total: 6,
        stage1: 4,
        tableHeaders: 1,
        chartHelper: 0,
        chartSecondRead: 0,
        embeddings: 1,
        unexpected: [],
      })
      const recovered = await captureCorpusSnapshot({ baseUrl, cookie, expectedPdfBytes: pdf, deadline: Date.now() + 30_000 })
      expect(recovered.items.map((i) => ({ kind: i.kind, title: i.title, pageNo: i.pageNo }))).toEqual([
        { kind: "chart", title: VECTOR_CHART.title, pageNo: 1 },
        { kind: "table", title: "Table 1. Revenue by region", pageNo: 2 },
      ])

      expect(await worker2.stopWithSigterm(20_000), `worker2 stderr: ${worker2.stderr()}`).toBe(0)
      expect(await web.stopWithSigterm(20_000), `web stderr: ${web.stderr()}`).toBe(0)
      await expect(verifyPortReleased(port)).resolves.toBeUndefined()
    } finally {
      await worker1?.cleanup()
      await worker2?.cleanup()
      await web.cleanup()
      await replay.close()
      cfg.cleanup()
      if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true })
    }
  }, 240_000)
})
