import { GatewayError, type FallbackReason, type GatewayCallOptions, type TransportContext } from "../ports/gateway"
import type { CapName } from "../../domain/answer/release"

export class AskCap extends Error {
  constructor(readonly cap: CapName) { super(cap) }
}

export interface AskCallOptions extends GatewayCallOptions {
  readonly attemptLimits?: { readonly remainingCalls: number; readonly maxRetries: number }
}

export interface AskTransportContext extends TransportContext {
  readonly retryIndex?: number
}

export class RetryableAttemptError extends GatewayError {
  constructor(error: Error, reason: FallbackReason, readonly delayMs: number) {
    super("provider_error", error.message, { cause: error, fallbackReason: reason })
  }
}
