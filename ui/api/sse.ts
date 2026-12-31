import { parseProblemResponse, parseRetryAfterMs, type ParsedProblem } from "./problem"

export interface SseEvent {
  readonly id?: string
  readonly event: string
  readonly data: string
}

export class SseHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId: string
  readonly retryAfterMs?: number
  readonly problem: ParsedProblem

  constructor(problem: ParsedProblem, retryAfterMs?: number) {
    super(problem.detail || problem.title || `SSE HTTP ${String(problem.status)}`)
    this.name = "SseHttpError"
    this.status = problem.status
    this.code = problem.code
    this.requestId = problem.requestId
    this.retryAfterMs = retryAfterMs ?? problem.retryAfterMs
    this.problem = problem
  }
}

export interface OpenSseOptions {
  readonly method?: "GET" | "POST"
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
  readonly lastEventId?: string
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly onEvent: (event: SseEvent) => void
  readonly onRetry?: (retryMs: number) => void
}

export interface SseStreamResult {
  readonly lastEventId?: string
  readonly sawShutdown: boolean
}

interface EventDraft {
  readonly id: string | undefined
  readonly event: string
  readonly dataLines: readonly string[]
  readonly hasFields: boolean
}

const EMPTY_DRAFT: EventDraft = { id: undefined, event: "message", dataLines: [], hasFields: false }

function applyFieldLine(
  line: string,
  draft: EventDraft,
  onRetry?: (retryMs: number) => void,
): EventDraft {
  if (line.startsWith(":")) return draft
  const colonIdx = line.indexOf(":")
  const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
  const rawVal = colonIdx === -1 ? "" : line.slice(colonIdx + 1)
  const value = rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal

  if (field === "data") {
    return { ...draft, dataLines: [...draft.dataLines, value], hasFields: true }
  }
  if (field === "event") {
    return { ...draft, event: value || "message", hasFields: true }
  }
  if (field === "id" && !value.includes("\0")) {
    return { ...draft, id: value, hasFields: true }
  }
  if (field === "retry" && /^\d+$/.test(value)) {
    onRetry?.(Number(value))
  }
  return draft
}

interface SseParserState {
  readonly buffer: string
  readonly pendingCr: boolean
}

function consumeCarriageReturn(chunkText: string, index: number): { readonly nextIndex: number; readonly pendingCr: boolean } {
  if (index + 1 >= chunkText.length) {
    return { nextIndex: index + 1, pendingCr: true }
  }
  return { nextIndex: chunkText[index + 1] === "\n" ? index + 2 : index + 1, pendingCr: false }
}

function scanSseChunk(
  chunkText: string,
  prev: SseParserState,
  onLine: (line: string) => void,
): SseParserState {
  let i = prev.pendingCr && chunkText.startsWith("\n") ? 1 : 0
  let buffer = prev.buffer
  let pendingCr = false
  while (i < chunkText.length) {
    const ch = chunkText[i]
    if (ch === "\n" || ch === "\r") {
      onLine(buffer)
      buffer = ""
      if (ch === "\r") {
        const cr = consumeCarriageReturn(chunkText, i)
        pendingCr = cr.pendingCr
        i = cr.nextIndex
      } else {
        i += 1
      }
    } else {
      buffer += ch
      i += 1
    }
  }
  return { buffer, pendingCr }
}

function createLineParser(options: Pick<OpenSseOptions, "lastEventId" | "onEvent" | "onRetry">) {
  let lastEventId = options.lastEventId
  let sawShutdown = false
  let state: SseParserState = { buffer: "", pendingCr: false }
  let draft: EventDraft = EMPTY_DRAFT

  const flush = (): void => {
    if (!draft.hasFields && draft.dataLines.length === 0) {
      draft = EMPTY_DRAFT
      return
    }
    if (draft.id !== undefined) lastEventId = draft.id
    if (draft.event === "shutdown") sawShutdown = true
    if (draft.dataLines.length > 0 || draft.event !== "message") {
      options.onEvent({
        ...(draft.id === undefined ? {} : { id: draft.id }),
        event: draft.event,
        data: draft.dataLines.join("\n"),
      })
    }
    draft = EMPTY_DRAFT
  }

  const processLine = (rawLine: string): void => {
    if (rawLine === "") flush()
    else draft = applyFieldLine(rawLine, draft, options.onRetry)
  }

  const consumeText = (chunkText: string): void => {
    state = scanSseChunk(chunkText, state, processLine)
  }

  const finish = (): SseStreamResult => {
    if (state.buffer.length > 0) {
      processLine(state.buffer)
      state = { buffer: "", pendingCr: false }
    }
    flush()
    return { lastEventId, sawShutdown }
  }

  return { consumeText, finish }
}

function buildSseRequestInit(options: OpenSseOptions): RequestInit {
  const headers = new Headers(options.headers)
  headers.set("Accept", "text/event-stream")
  if (options.lastEventId) headers.set("Last-Event-ID", options.lastEventId)

  let bodyInit: BodyInit | undefined
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json")
    bodyInit = JSON.stringify(options.body)
  }

  return {
    method: options.method ?? "GET",
    headers,
    body: bodyInit,
    credentials: "same-origin",
    signal: options.signal,
  }
}

export async function openSseStream(url: string, options: OpenSseOptions): Promise<SseStreamResult> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const response = await fetchImpl(url, buildSseRequestInit(options))

  if (!response.ok) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"))
    const problem = await parseProblemResponse(response)
    throw new SseHttpError(problem, retryAfterMs)
  }

  const parser = createLineParser(options)
  if (!response.body) {
    return parser.finish()
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8")
  try {
    let chunk = await reader.read()
    while (!chunk.done) {
      parser.consumeText(decoder.decode(chunk.value, { stream: true }))
      chunk = await reader.read()
    }
    const tail = decoder.decode()
    if (tail) parser.consumeText(tail)
  } finally {
    reader.releaseLock()
  }

  return parser.finish()
}
