import type { JobEventView, JobView } from "../core/application/local/jobs"
import type { SseHub } from "../core/application/local/sse-hub"

const TERMINAL_STAGES = new Set(["job.succeeded", "job.failed", "job.dead", "job.canceled"])
const TERMINAL_STATES = new Set(["succeeded", "failed", "dead", "canceled"])
export const DEFAULT_SSE_KEEPALIVE_MS = 15_000
const KEEPALIVE_MS = DEFAULT_SSE_KEEPALIVE_MS
const POLL_MS = 100

export interface JobSseOptions {
  readonly request: Request
  readonly loadJob: () => Promise<JobView | null>
  readonly loadEvents: (afterSeq: number) => Promise<readonly JobEventView[] | null>
  readonly sseHub: SseHub
  readonly principalKey?: string
  readonly pollIntervalMs?: number
  readonly keepaliveMs?: number
}

function parseLastEventId(request: Request): number {
  const raw = request.headers.get("last-event-id")?.trim()
  if (!raw || !/^\d+$/.test(raw)) {
    return 0
  }
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

class JobSseSession {
  private lastSeq: number
  private closed = false
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private unregister: (() => void) | null = null
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null
  private readonly encoder = new TextEncoder()

  constructor(
    private readonly options: JobSseOptions,
    preRegisteredUnregister?: () => void,
  ) {
    this.lastSeq = parseLastEventId(options.request)
    this.unregister = preRegisteredUnregister ?? null
  }

  sendShutdown(): void {
    this.enqueueText("event: shutdown\ndata: {}\n\n")
    this.finish()
  }

  start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    this.controller = controller
    this.unregister ??= this.options.sseHub.register(
      { sendShutdown: () => { this.sendShutdown() } },
      this.options.principalKey,
    )
    this.options.request.signal.addEventListener("abort", () => {
      this.finish()
    })
    this.keepaliveTimer = setInterval(() => {
      this.enqueueText(": keepalive\n\n")
    }, this.options.keepaliveMs ?? KEEPALIVE_MS)
    void this.pollOnce()
  }

  cancel(): void {
    this.closed = true
    this.cleanup()
  }

  private cleanup(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    this.unregister?.()
    this.unregister = null
  }

  private finish(): void {
    if (this.closed) return
    this.closed = true
    this.cleanup()
    try {
      this.controller?.close()
    } catch {
      // Stream already closed by client disconnect
    }
  }

  private enqueueText(text: string): void {
    if (this.closed || !this.controller) return
    try {
      this.controller.enqueue(this.encoder.encode(text))
    } catch {
      this.finish()
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.closed) return
    try {
      const events = await this.options.loadEvents(this.lastSeq)
      if (events === null) {
        this.finish()
        return
      }
      let sawTerminal = false
      for (const ev of events) {
        if (ev.seq <= this.lastSeq) continue
        this.lastSeq = ev.seq
        this.enqueueText(`id: ${String(ev.seq)}\nevent: ${ev.stage}\ndata: ${ev.detailJson}\n\n`)
        sawTerminal ||= TERMINAL_STAGES.has(ev.stage)
      }
      const job = sawTerminal ? null : await this.options.loadJob()
      if (sawTerminal || !job || TERMINAL_STATES.has(job.state)) {
        this.finish()
        return
      }
      this.pollTimer = setTimeout(() => {
        void this.pollOnce()
      }, this.options.pollIntervalMs ?? POLL_MS)
    } catch {
      this.finish()
    }
  }
}

export function createJobSseResponse(options: JobSseOptions): Response {
  let sessionRef: JobSseSession | null = null
  let preUnregister: (() => void) | undefined
  if (options.principalKey) {
    const acquired = options.sseHub.tryRegister(
      { sendShutdown: () => { sessionRef?.sendShutdown() } },
      options.principalKey,
    )
    if (!acquired) {
      throw Object.assign(new Error("Concurrent SSE stream limit exceeded"), {
        code: "sse_stream_limit",
      })
    }
    preUnregister = acquired
  }
  const session = new JobSseSession(options, preUnregister)
  sessionRef = session
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      session.start(controller)
    },
    cancel: () => {
      session.cancel()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  })
}

const SIGTERM_REGISTERED_SYMBOL = Symbol.for("exhibit.sigtermRegistered")
const CONTAINER_SYMBOL = Symbol.for("exhibit.container")

interface ClosableContainer {
  readonly close?: () => Promise<void>
}

export function registerNodeShutdownHandler(): void {
  const bag = globalThis as Record<symbol, unknown>
  if (bag[SIGTERM_REGISTERED_SYMBOL]) {
    return
  }
  bag[SIGTERM_REGISTERED_SYMBOL] = true

  let draining = false
  process.on("SIGTERM", () => {
    if (draining) {
      process.exit(0)
    }
    draining = true

    const container = bag[CONTAINER_SYMBOL] as ClosableContainer | undefined
    const drain = container?.close ? container.close() : Promise.resolve()
    void drain
      .catch(() => {
        // Ignore shutdown hook errors so SIGTERM still exits cleanly
      })
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, 100)))
      .finally(() => {
        process.exit(0)
      })
  })
}
