import {
  GatewayError,
  type FallbackReason,
  type GatewayTransport,
  type TransportContext,
  type TransportRequest,
  type TransportResponse,
} from "../../application/ports/gateway"
import { retry } from "../gateway-openrouter/retry"
import { throwRetryableAttempt } from "../gateway-openrouter/client"
import type { AskTransportContext } from "../../application/ask/attempts"

export type FakeTransportOutcome =
  | ({ readonly kind: "ok" } & TransportResponse)
  | {
      readonly kind: "error"
      readonly status?: number
      readonly retryAfter?: string
      readonly message: string
      readonly fallbackReason?: FallbackReason
    }

export type FakeTransportScript =
  | readonly FakeTransportOutcome[]
  | ((req: TransportRequest, attemptIndex: number) => FakeTransportOutcome | Promise<FakeTransportOutcome>)

export interface FakeGatewayTransport extends GatewayTransport {
  readonly requests: readonly TransportRequest[]
}

class FakeScriptError extends Error {
  readonly status?: number
  readonly retryAfter?: string
  readonly fallbackReason: FallbackReason

  constructor(outcome: Extract<FakeTransportOutcome, { readonly kind: "error" }>) {
    super(outcome.message)
    this.name = "FakeScriptError"
    this.status = outcome.status
    this.retryAfter = outcome.retryAfter
    this.fallbackReason = outcome.fallbackReason ?? (outcome.status === 429 ? "rate_limit" : "http_5xx")
  }
}

function wrapFakeError(err: unknown, ctx: TransportContext): unknown {
  if (err instanceof GatewayError) return err
  if (err instanceof FakeScriptError) {
    if (ctx.deadlineAt !== undefined && ctx.clock.now().getTime() >= ctx.deadlineAt) {
      return new GatewayError("gateway_timeout", "Web gateway deadline exceeded", { fallbackReason: "timeout", cause: err })
    }
    return new GatewayError("provider_error", err.message, { fallbackReason: err.fallbackReason, cause: err })
  }
  return err
}

function toTransportResponse(outcome: Extract<FakeTransportOutcome, { readonly kind: "ok" }>): TransportResponse {
  return {
    payload: outcome.payload, actualModel: outcome.actualModel, actualProvider: outcome.actualProvider,
    inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens, audioMs: outcome.audioMs,
    providerCostUsd: outcome.providerCostUsd, latencyMs: outcome.latencyMs, cacheHit: outcome.cacheHit,
  }
}

export function createFakeGatewayTransport(
  script: FakeTransportScript,
  options?: { readonly retryAttempts?: number },
): FakeGatewayTransport {
  const requests: TransportRequest[] = []
  let callIndex = 0
  const attempts = options?.retryAttempts ?? (typeof script === "function" ? 5 : 1)

  const runAttempt = async (req: TransportRequest, ctx: TransportContext): Promise<TransportResponse> => {
    if (ctx.deadlineAt !== undefined && ctx.clock.now().getTime() >= ctx.deadlineAt) {
      throw new GatewayError("gateway_timeout", "Web gateway deadline exceeded", { fallbackReason: "timeout" })
    }
    requests.push(req)
    const idx = callIndex
    callIndex += 1
    const outcome: FakeTransportOutcome | undefined =
      typeof script === "function" ? await script(req, idx) : script.at(idx)
    if (!outcome) {
      throw new GatewayError("provider_error", `FakeGatewayTransport exhausted at call ${String(idx)}`, { fallbackReason: "http_5xx" })
    }
    if (outcome.kind === "error") throw new FakeScriptError(outcome)
    return toTransportResponse(outcome)
  }

  return {
    requests,
    async send(req: TransportRequest, ctx: AskTransportContext): Promise<TransportResponse> {
      try {
        if (ctx.retryIndex !== undefined) return await runAttempt(req, ctx)
        return await retry(() => runAttempt(req, ctx), { attempts, clock: ctx.clock, signal: ctx.signal, deadlineAt: ctx.deadlineAt })
      } catch (err) {
        throwRetryableAttempt(err, ctx)
        throw wrapFakeError(err, ctx)
      }
    },
  }
}
