import { isLoopbackBaseUrl } from "../../domain/ai/privacy"
import {
  GatewayError,
  type FallbackReason,
  type GatewayTransport,
  type TransportContext,
  type TransportRequest,
  type TransportResponse,
} from "../../application/ports/gateway"
import { RetryableAttemptError, type AskTransportContext } from "../../application/ask/attempts"
import { isRetryable, retry, retryDelayMs } from "./retry"
import { buildOpenRouterRequest, parseOpenRouterResponse } from "./wire"

export interface OpenRouterTransportOptions {
  readonly baseUrl: string
  readonly apiKey?: string
  readonly retryAttempts?: number
  readonly fetchImpl?: typeof fetch
  readonly requireApiKeyForRemote?: boolean
}

function fallbackReasonForStatus(status: number): FallbackReason {
  if (status === 429) return "rate_limit"
  if (status === 408) return "timeout"
  if (status === 402) return "budget"
  if (status === 401 || status === 403) return "policy"
  if (status === 404) return "capability"
  if (status >= 400 && status < 500) return "http_4xx"
  return "http_5xx"
}

class OpenRouterHttpError extends Error {
  readonly status: number
  readonly retryAfter?: string
  readonly fallbackReason: FallbackReason

  constructor(status: number, message: string, retryAfter?: string) {
    super(message)
    this.name = "OpenRouterHttpError"
    this.status = status
    this.retryAfter = retryAfter
    this.fallbackReason = fallbackReasonForStatus(status)
  }
}

async function dispatchOnce(params: {
  readonly baseUrl: string
  readonly apiKey: string | undefined
  readonly fetchFn: typeof fetch
  readonly req: TransportRequest
  readonly ctx: TransportContext
}): Promise<TransportResponse> {
  const { baseUrl, apiKey, fetchFn, req, ctx } = params
  const startedAt = ctx.clock.now().getTime()
  const { url, init } = buildOpenRouterRequest({ baseUrl, apiKey, req, signal: ctx.signal })
  const res = await fetchFn(url, init)
  const latencyMs = Math.max(0, ctx.clock.now().getTime() - startedAt)

  if (!res.ok) {
    const retryAfter = res.headers.get("retry-after") ?? undefined
    const errText = await res.text().catch(() => "")
    throw new OpenRouterHttpError(res.status, `OpenRouter HTTP ${String(res.status)}: ${errText.slice(0, 200)}`, retryAfter)
  }
  return parseOpenRouterResponse(res, req, latencyMs)
}

function wrapTransportError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err
  if (err instanceof OpenRouterHttpError) {
    return new GatewayError("provider_error", err.message, { fallbackReason: err.fallbackReason, cause: err })
  }
  return new GatewayError("provider_error", err instanceof Error ? err.message : String(err), {
    fallbackReason: "http_5xx",
    cause: err,
  })
}

export function createOpenRouterTransport(options: OpenRouterTransportOptions): GatewayTransport {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const attempts = options.retryAttempts ?? 3

  return {
    async send(req: TransportRequest, ctx: AskTransportContext): Promise<TransportResponse> {
      // AC-60: local_only or local provider route with a non-loopback base URL MUST throw before any socket opens
      if ((req.privacy === "local_only" || req.provider.local) && !isLoopbackBaseUrl(options.baseUrl)) {
        throw new GatewayError("policy", "local_only privacy requires CS_MODEL_BASE_URL to be a loopback address", {
          fallbackReason: "policy",
        })
      }
      if (options.requireApiKeyForRemote && !options.apiKey?.trim() && !isLoopbackBaseUrl(options.baseUrl)) {
        throw new GatewayError(
          "capability_unavailable",
          "Missing OPENROUTER_API_KEY for the remote model route. Set OPENROUTER_API_KEY or configure CS_MODEL_BASE_URL to a local loopback endpoint, then retry.",
          { fallbackReason: "policy" },
        )
      }
      try {
        if (ctx.retryIndex !== undefined) {
          return await dispatchOnce({ baseUrl: options.baseUrl, apiKey: options.apiKey, fetchFn, req, ctx })
        }
        return await retry(
          () => {
            if (ctx.deadlineAt !== undefined && ctx.clock.now().getTime() >= ctx.deadlineAt) {
              throw new GatewayError("gateway_timeout", "Web gateway deadline exceeded", { fallbackReason: "timeout" })
            }
            return dispatchOnce({ baseUrl: options.baseUrl, apiKey: options.apiKey, fetchFn, req, ctx })
          },
          { attempts, clock: ctx.clock, signal: ctx.signal, deadlineAt: ctx.deadlineAt },
        )
      } catch (err) {
        throwRetryableAttempt(err, ctx)
        throw wrapTransportError(err)
      }
    },
  }
}

export function throwRetryableAttempt(error: unknown, ctx: AskTransportContext): void {
  if (ctx.retryIndex === undefined || !(error instanceof Error) || error instanceof GatewayError) return
  const status = "status" in error ? error.status : undefined
  if (!isRetryable(error) && !(typeof status === "number" && (status === 429 || status >= 500))) return
  const reason = typeof status === "number" ? fallbackReasonForStatus(status) : "http_5xx"
  throw new RetryableAttemptError(error, reason, retryDelayMs(error, ctx.retryIndex, ctx.clock.now().getTime()))
}
