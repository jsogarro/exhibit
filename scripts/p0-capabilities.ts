import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { createSqliteVecCandidate } from "../bench/vector/sqlite-vec"
import { createPaidPreflight, parsePaidCliFlags, type PlannedCall } from "./lib/paid-preflight"

export type P0Modality = "embeddings" | "rerank" | "stt" | "tts"
export interface P0TransportRequest { readonly url: string; readonly method: "POST"; readonly headers: Readonly<Record<string, string>>; readonly body: string | Uint8Array }
export interface P0TransportResponse { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string | Uint8Array }
export type P0Transport = (req: P0TransportRequest) => Promise<P0TransportResponse>

export interface ModalityCapability {
  readonly status: "available" | "missing" | "error"; readonly endpoint: string; readonly requestFormat: string
  readonly httpStatus: number; readonly responseContentType: string | null; readonly costField: string | null
  readonly observedCostUsd: number | null; readonly dims?: number; readonly reason?: string
}
export interface UlidCheckResult { readonly passed: boolean; readonly sampleId: string; readonly length: number; readonly queried: boolean; readonly deleted: boolean }
export interface P0CapabilitiesReport {
  readonly schemaVersion: "cs.proto.p0/1"; readonly generatedAt: string; readonly baseUrl: string
  readonly modalities: Readonly<Record<P0Modality, ModalityCapability>>; readonly ulidCheck: UlidCheckResult
}
export interface RunP0Options {
  readonly maxUsd: number; readonly budget: string; readonly baseUrl?: string; readonly dataRoot?: string
  readonly outPath?: string; readonly captureDir?: string; readonly apiKey?: string
  readonly transport?: P0Transport; readonly log?: (line: string) => void
}

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"
const REDACTED_HEADERS = new Set(["authorization", "x-api-key", "cookie", "set-cookie", "proxy-authorization"])
const P0_CALL_PLAN: readonly (PlannedCall & { readonly modality: P0Modality; readonly voice?: string })[] = [
  { modality: "embeddings", task: "p0.embeddings", provider: "openrouter", model: "openai/text-embedding-3-small", caseId: "public-text-1", priceCeilingUsd: 0.001, maxRetries: 0 },
  { modality: "rerank", task: "p0.rerank", provider: "openrouter", model: "cohere/rerank-v3.5", caseId: "public-text-1", priceCeilingUsd: 0.002, maxRetries: 0 },
  { modality: "stt", task: "p0.stt", provider: "openrouter", model: "openai/whisper-1", caseId: "synthetic-wav-1", priceCeilingUsd: 0.005, maxRetries: 0 },
  { modality: "tts", task: "p0.tts", provider: "openrouter", model: "google/gemini-2.5-flash-tts", voice: "Kore", caseId: "public-text-1", priceCeilingUsd: 0.005, maxRetries: 0 },
]

function buildSyntheticWav(durationSec = 0.1, sampleRate = 16000): Buffer {
  const numSamples = Math.max(1, Math.floor(durationSec * sampleRate))
  const dataBytes = numSamples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write("RIFF", 0, "ascii"); buf.writeUInt32LE(36 + dataBytes, 4); buf.write("WAVE", 8, "ascii")
  buf.write("fmt ", 12, "ascii"); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34); buf.write("data", 36, "ascii"); buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < numSamples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 1600), 44 + i * 2)
  }
  return buf
}

function buildMultipartAudioBody(wav: Buffer, model: string): { readonly contentType: string; readonly body: Buffer } {
  const b = "----ExhibitP0Boundary0001"
  const head = Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n` +
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="synthetic.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    "utf8",
  )
  return { contentType: `multipart/form-data; boundary=${b}`, body: Buffer.concat([head, wav, Buffer.from(`\r\n--${b}--\r\n`, "utf8")]) }
}

async function defaultFetchTransport(req: P0TransportRequest): Promise<P0TransportResponse> {
  const body: BodyInit = typeof req.body === "string"
    ? req.body
    : new Uint8Array(Array.from(req.body))
  const resp = await fetch(req.url, { method: req.method, headers: { ...req.headers }, body })
  const headers: Record<string, string> = {}
  resp.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
  const ct = headers["content-type"] ?? ""
  const respBody = ct.includes("json") || ct.startsWith("text/") ? await resp.text() : new Uint8Array(await resp.arrayBuffer())
  return { status: resp.status, headers, body: respBody }
}

function getHeader(headers: Readonly<Record<string, string>>, name: string): string | null {
  const target = name.toLowerCase()
  const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === target)
  return entry ? entry[1] : null
}

function redactHeaders(headers: Readonly<Record<string, string>>, secret: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    out[lower] = REDACTED_HEADERS.has(lower) ? "[REDACTED]" : val.split(secret).join("[REDACTED]")
  }
  return out
}

function parseJsonBody(body: string | Uint8Array): unknown {
  if (typeof body !== "string" || !body.trimStart().startsWith("{")) return null
  try {
    return JSON.parse(body)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
}

function extractBodyCost(parsed: unknown): { readonly costField: string; readonly observedCostUsd: number } | null {
  if (!parsed || typeof parsed !== "object") return null
  const obj = parsed as Record<string, unknown>
  const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : null
  const candidates: readonly [string, unknown][] = [
    ["usage.cost", usage?.cost], ["usage.total_cost", usage?.total_cost],
    ["cost", obj.cost], ["total_cost", obj.total_cost],
  ]
  const hit = candidates.find(([, val]) => typeof val === "number")
  return hit ? { costField: hit[0], observedCostUsd: hit[1] as number } : null
}

function extractCostInfo(parsed: unknown, headers: Readonly<Record<string, string>>): { readonly costField: string | null; readonly observedCostUsd: number | null } {
  const fromBody = extractBodyCost(parsed)
  if (fromBody) return fromBody
  const hdr = getHeader(headers, "x-openrouter-cost")
  return hdr !== null && Number.isFinite(Number(hdr))
    ? { costField: "header:x-openrouter-cost", observedCostUsd: Number(hdr) }
    : { costField: null, observedCostUsd: null }
}

function extractDims(parsed: unknown): number | undefined {
  if (!parsed || typeof parsed !== "object") return undefined
  const data = (parsed as { readonly data?: unknown }).data
  if (!Array.isArray(data) || data.length === 0) return undefined
  const first = data[0] as { readonly embedding?: unknown }
  return Array.isArray(first.embedding) ? first.embedding.length : undefined
}

function buildProbeRequest(opts: { readonly baseUrl: string; readonly modality: P0Modality; readonly model: string; readonly voice?: string; readonly apiKey: string }): {
  readonly endpoint: string; readonly requestFormat: string; readonly req: P0TransportRequest
} {
  const cleanBase = opts.baseUrl.replace(/\/+$/, "")
  const auth = { authorization: `Bearer ${opts.apiKey}` }
  if (opts.modality === "stt") {
    const mp = buildMultipartAudioBody(buildSyntheticWav(), opts.model)
    return {
      endpoint: "/audio/transcriptions",
      requestFormat: "POST /audio/transcriptions multipart/form-data { model, file(wav) }",
      req: { url: `${cleanBase}/audio/transcriptions`, method: "POST", headers: { ...auth, "content-type": mp.contentType }, body: mp.body },
    }
  }
  const specs: Record<"embeddings" | "rerank" | "tts", { readonly endpoint: string; readonly format: string; readonly payload: unknown }> = {
    embeddings: { endpoint: "/embeddings", format: "POST /embeddings JSON { model, input }", payload: { model: opts.model, input: "Quarterly GDP growth increased by 2.4 percent." } },
    rerank: { endpoint: "/rerank", format: "POST /rerank JSON { model, query, documents }", payload: { model: opts.model, query: "quarterly gdp growth", documents: ["Quarterly GDP growth increased by 2.4 percent.", "Average rainfall in October was 32 mm."] } },
    tts: { endpoint: "/audio/speech", format: "POST /audio/speech JSON { model, voice, response_format, input }", payload: { model: opts.model, voice: opts.voice, response_format: "wav", input: "Revenue rose three percent." } },
  }
  const spec = specs[opts.modality]
  return {
    endpoint: spec.endpoint,
    requestFormat: spec.format,
    req: { url: `${cleanBase}${spec.endpoint}`, method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(spec.payload) },
  }
}

function writeCapturedFixture(opts: {
  readonly captureDir: string; readonly modality: P0Modality; readonly endpoint: string
  readonly response: P0TransportResponse; readonly secret: string
}): void {
  mkdirSync(opts.captureDir, { recursive: true })
  const isString = typeof opts.response.body === "string"
  const serializedBody = isString
    ? opts.response.body.split(opts.secret).join("[REDACTED]")
    : Buffer.from(opts.response.body).toString("base64")
  writeFileSync(
    path.join(opts.captureDir, `${opts.modality}.json`),
    `${JSON.stringify({ modality: opts.modality, endpoint: opts.endpoint, status: opts.response.status, headers: redactHeaders(opts.response.headers, opts.secret), bodyEncoding: isString ? "utf8" : "base64", body: serializedBody }, null, 2)}\n`,
    "utf8",
  )
}

function classifyModalityResponse(opts: {
  readonly modality: P0Modality; readonly endpoint: string; readonly requestFormat: string; readonly response: P0TransportResponse
}): ModalityCapability {
  const { modality, endpoint, requestFormat, response } = opts
  const parsed = parseJsonBody(response.body)
  const contentType = getHeader(response.headers, "content-type")
  const { costField, observedCostUsd } = extractCostInfo(parsed, response.headers)
  if (response.status >= 200 && response.status < 300) {
    const dims = modality === "embeddings" ? extractDims(parsed) : undefined
    return { status: "available", endpoint, requestFormat, httpStatus: response.status, responseContentType: contentType, costField, observedCostUsd, ...(dims === undefined ? {} : { dims }) }
  }
  const isMissing = response.status === 404 || response.status === 405 || response.status === 501
  return {
    status: isMissing ? "missing" : "error", endpoint, requestFormat, httpStatus: response.status,
    responseContentType: contentType, costField: isMissing ? null : costField,
    observedCostUsd: isMissing ? null : observedCostUsd, reason: `HTTP ${String(response.status)}`,
  }
}

async function runUlidRoundTripCheck(): Promise<UlidCheckResult> {
  const sampleId = "itv_01ARZ3NDEKTSV4RRFFQ69G5FAV"
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-p0-ulid-"))
  const candidate = createSqliteVecCandidate({ dbPath: path.join(dir, "ulid.db"), dims: 4, layout: "partition-key" })
  try {
    await candidate.upsert([{ id: sampleId, workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV", vector: new Float32Array([1, 0, 0, 0]) }])
    const hits = await candidate.query(new Float32Array([1, 0, 0, 0]), 1, { workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" })
    const queried = hits.length === 1 && hits[0].id === sampleId
    const deletedCount = await candidate.deleteIds([sampleId])
    const remaining = await candidate.query(new Float32Array([1, 0, 0, 0]), 1, { workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" })
    const deleted = deletedCount === 1 && remaining.length === 0
    return { passed: queried && deleted && sampleId.length === 30, sampleId, length: sampleId.length, queried, deleted }
  } finally {
    await candidate.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function runP0Capabilities(options: RunP0Options): Promise<P0CapabilitiesReport> {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL
  const transport = options.transport ?? defaultFetchTransport
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is required in process.env for P0 capability probes")

  const guard = createPaidPreflight({ maxUsd: options.maxUsd, budget: options.budget, calls: P0_CALL_PLAN, dataRoot: options.dataRoot, log: options.log })
  const modalities = {} as Record<P0Modality, ModalityCapability>
  for (const call of P0_CALL_PLAN) {
    const probe = buildProbeRequest({ baseUrl, modality: call.modality, model: call.model, voice: call.voice, apiKey })
    const response = await guard.execute(call, async () => {
      const resp = await transport(probe.req)
      const { observedCostUsd } = extractCostInfo(parseJsonBody(resp.body), resp.headers)
      return { value: resp, actualCostUsd: observedCostUsd ?? undefined }
    })
    if (options.captureDir) {
      writeCapturedFixture({ captureDir: options.captureDir, modality: call.modality, endpoint: probe.endpoint, response, secret: apiKey })
    }
    modalities[call.modality] = classifyModalityResponse({ modality: call.modality, endpoint: probe.endpoint, requestFormat: probe.requestFormat, response })
  }
  const report: P0CapabilitiesReport = {
    schemaVersion: "cs.proto.p0/1", generatedAt: new Date().toISOString(), baseUrl,
    modalities, ulidCheck: await runUlidRoundTripCheck(),
  }
  if (options.outPath) {
    mkdirSync(path.dirname(path.resolve(options.outPath)), { recursive: true })
    writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  }
  return report
}

function readFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name)
  return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : undefined
}

async function runCli(argv: readonly string[]): Promise<void> {
  const { maxUsd, budget } = parsePaidCliFlags(argv)
  const outPath = readFlag(argv, "--out")
  const report = await runP0Capabilities({ maxUsd, budget, baseUrl: readFlag(argv, "--base-url"), outPath, captureDir: readFlag(argv, "--capture") })
  if (!outPath) console.log(JSON.stringify(report, null, 2))
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  await runCli(process.argv.slice(2))
}
