import { privacyWireFlags } from "../../domain/ai/privacy"
import type { ModelPayload, TransportRequest, TransportResponse } from "../../application/ports/gateway"

export function buildProviderWire(req: TransportRequest): Record<string, unknown> {
  const flags = privacyWireFlags(req.privacy, req.provider.allowFallbacks)
  return {
    order: [...req.provider.order],
    data_collection: flags.data_collection,
    zdr: flags.zdr,
    allow_fallbacks: flags.allow_fallbacks,
  }
}

function buildHeaders(apiKey: string | undefined, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = { "X-Title": "exhibit" }
  if (contentType) headers["Content-Type"] = contentType
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  return headers
}

function jsonInit(apiKey: string | undefined, body: Record<string, unknown>, signal: AbortSignal): RequestInit {
  return { method: "POST", headers: buildHeaders(apiKey, "application/json"), body: JSON.stringify(body), signal }
}

function buildChatBody(req: TransportRequest, payload: Extract<ModelPayload, { readonly kind: "chat" }>, provider: Record<string, unknown>) {
  return {
    model: req.model, messages: payload.messages,
    temperature: req.params.temperature, max_tokens: req.params.maxOutputTokens, provider,
    ...(req.params.seed === undefined ? {} : { seed: req.params.seed }),
    ...(payload.responseFormat ? { response_format: payload.responseFormat } : {}),
  }
}

function buildSttForm(req: TransportRequest, payload: Extract<ModelPayload, { readonly kind: "stt" }>): FormData {
  const form = new FormData()
  form.set("model", req.model)
  form.set("file", new Blob([new Uint8Array(payload.audioBytes)], { type: payload.mimeType ?? "audio/wav" }), payload.filename ?? "audio.wav")
  if (payload.language) form.set("language", payload.language)
  return form
}

export function buildOpenRouterRequest(params: {
  readonly baseUrl: string
  readonly apiKey: string | undefined
  readonly req: TransportRequest
  readonly signal: AbortSignal
}): { readonly url: string; readonly init: RequestInit } {
  const base = params.baseUrl.replace(/\/+$/, "")
  const provider = buildProviderWire(params.req)
  const { req, apiKey, signal } = params

  if (req.payload.kind === "chat") {
    return { url: `${base}/chat/completions`, init: jsonInit(apiKey, buildChatBody(req, req.payload, provider), signal) }
  }
  if (req.payload.kind === "embeddings") {
    const dimensions = req.payload.dimensions ?? req.params.dimensions
    const body = {
      model: req.model,
      input: req.payload.input,
      provider,
      ...(dimensions === undefined ? {} : { dimensions }),
    }
    return { url: `${base}/embeddings`, init: jsonInit(apiKey, body, signal) }
  }
  if (req.payload.kind === "rerank") {
    const body = { model: req.model, query: req.payload.query, documents: req.payload.documents, provider, ...(req.payload.topN === undefined ? {} : { top_n: req.payload.topN }) }
    return { url: `${base}/rerank`, init: jsonInit(apiKey, body, signal) }
  }
  if (req.payload.kind === "stt") {
    return { url: `${base}/audio/transcriptions`, init: { method: "POST", headers: buildHeaders(apiKey), body: buildSttForm(req, req.payload), signal } }
  }
  const ttsBody = {
    model: req.model, voice: req.payload.voice ?? req.params.voice ?? "alloy",
    response_format: req.payload.responseFormat ?? req.params.responseFormat ?? "wav",
    input: req.payload.input, provider,
  }
  return { url: `${base}/audio/speech`, init: jsonInit(apiKey, ttsBody, signal) }
}

function normalizeChatFinishReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const upper = raw.trim().toUpperCase()
  if (upper.length === 0) return undefined
  if (upper === "CONTENT_FILTER") return "SAFETY"
  if (upper === "LENGTH") return "MAX_TOKENS"
  return upper
}

interface UsageMeta {
  readonly usage: Record<string, unknown>
  readonly providerCostUsd: number | null
  readonly actualModel: string
  readonly actualProvider: string
}

function extractUsageMeta(json: Record<string, unknown>, res: Response, req: TransportRequest): UsageMeta {
  const usage = json.usage && typeof json.usage === "object" ? (json.usage as Record<string, unknown>) : {}
  const defaultProvider = req.provider.order[0] ?? "unknown"
  return {
    usage,
    providerCostUsd: typeof usage.cost === "number" ? usage.cost : null,
    actualModel: typeof json.model === "string" ? json.model : req.model,
    actualProvider: typeof json.provider === "string" ? json.provider : (res.headers.get("x-provider-name") ?? defaultProvider),
  }
}

const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null)

function parseEmbeddingsPayload(json: Record<string, unknown>): { readonly embeddings: readonly (readonly number[])[] } {
  const data = Array.isArray(json.data) ? (json.data as readonly { readonly embedding?: readonly number[] }[]) : []
  return { embeddings: data.map((d) => d.embedding ?? []) }
}

function parseChatPayload(json: Record<string, unknown>): {
  readonly text: string | undefined
  readonly finishReason: string | undefined
} {
  const choices = Array.isArray(json.choices)
    ? (json.choices as readonly {
        readonly finish_reason?: unknown
        readonly native_finish_reason?: unknown
        readonly message?: { readonly content?: unknown }
      }[])
    : []
  const first = choices.at(0)
  const content = first?.message?.content
  const finishReason =
    normalizeChatFinishReason(first?.finish_reason) ??
    normalizeChatFinishReason(first?.native_finish_reason)
  return {
    text: typeof content === "string" ? content : undefined,
    finishReason,
  }
}

function parseJsonModality(json: Record<string, unknown>, kind: ModelPayload["kind"], meta: UsageMeta): Omit<TransportResponse, "latencyMs"> {
  const base = { actualModel: meta.actualModel, actualProvider: meta.actualProvider, providerCostUsd: meta.providerCostUsd }
  if (kind === "embeddings") {
    return { ...base, payload: parseEmbeddingsPayload(json), inputTokens: numOrNull(meta.usage.prompt_tokens), outputTokens: 0 }
  }
  if (kind === "rerank") {
    return { ...base, payload: { results: Array.isArray(json.results) ? json.results : [] }, inputTokens: null, outputTokens: null }
  }
  if (kind === "stt") {
    const seconds = numOrNull(meta.usage.seconds)
    return { ...base, payload: { text: typeof json.text === "string" ? json.text : "" }, inputTokens: null, outputTokens: null, audioMs: seconds === null ? null : Math.round(seconds * 1_000) }
  }
  return { ...base, payload: parseChatPayload(json), inputTokens: numOrNull(meta.usage.prompt_tokens), outputTokens: numOrNull(meta.usage.completion_tokens) }
}

export async function parseOpenRouterResponse(
  res: Response,
  req: TransportRequest,
  latencyMs: number,
): Promise<TransportResponse> {
  if (req.payload.kind === "tts") {
    const buf = Buffer.from(await res.arrayBuffer())
    return {
      payload: { audioBase64: buf.toString("base64"), contentType: res.headers.get("content-type") ?? "audio/wav" },
      actualModel: req.model, actualProvider: res.headers.get("x-provider-name") ?? (req.provider.order[0] ?? "unknown"),
      inputTokens: null, outputTokens: null, providerCostUsd: null, latencyMs,
    }
  }
  const json = (await res.json()) as Record<string, unknown>
  const meta = extractUsageMeta(json, res, req)
  return { ...parseJsonModality(json, req.payload.kind, meta), latencyMs }
}
