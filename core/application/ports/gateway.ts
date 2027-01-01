import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import type { PrivacyLevel } from "../../domain/ai/privacy"
import type { RouteDecision, RouteRequest } from "../../domain/ai/route"
import type { Task } from "../../domain/ai/tasks"
import type { Principal } from "../local/principal"

export const WEB_GATEWAY_DEADLINE_MS = 60_000

export type GatewaySource = "web" | "api" | "mcp" | "job"
export type CostSource = "provider" | "estimated"
export type LedgerStatus = "ok" | "error" | "refused" | "canceled"
export type FallbackReason =
  | "http_5xx"
  | "http_4xx"
  | "rate_limit"
  | "timeout"
  | "schema_invalid"
  | "capability"
  | "budget"
  | "policy"

export interface GatewayClock extends Clock {
  sleep?(ms: number, signal?: AbortSignal): Promise<void>
}

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant"
  readonly content:
    | string
    | readonly (
        | { readonly type: "text"; readonly text: string }
        | { readonly type: "image_url"; readonly image_url: { readonly url: string } }
      )[]
}

export type ModelPayload =
  | {
      readonly kind: "chat"
      readonly messages: readonly ChatMessage[]
      readonly responseFormat?: { readonly type: "json_object" } | { readonly type: "json_schema"; readonly json_schema: Record<string, unknown> }
      readonly promptSha?: string
      readonly schemaSha?: string
      readonly rendererVersion?: string
      readonly dpi?: number
    }
  | {
      readonly kind: "embeddings"
      readonly input: string | readonly string[]
      readonly dimensions?: number
      readonly promptSha?: string
      readonly schemaSha?: string
    }
  | {
      readonly kind: "rerank"
      readonly query: string
      readonly documents: readonly string[]
      readonly topN?: number
      readonly promptSha?: string
      readonly schemaSha?: string
    }
  | {
      readonly kind: "stt"
      readonly audioBytes: Uint8Array
      readonly mimeType?: string
      readonly filename?: string
      readonly language?: string
      readonly promptSha?: string
      readonly schemaSha?: string
    }
  | {
      readonly kind: "tts"
      readonly input: string
      readonly voice?: string
      readonly responseFormat?: string
      readonly promptSha?: string
      readonly schemaSha?: string
    }

export interface UsageReservation {
  readonly id: Id<"rsv">
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job"> | null
  readonly userId: Id<"usr"> | null
  readonly apiKeyId: Id<"key"> | null
  readonly task: Task
  readonly micros: number
  readonly createdAt: string
  readonly expiresAt: string
}

export interface BudgetDenied {
  readonly ok: false
  readonly reason: "job_budget" | "thread_budget" | "cap"
  readonly remainingMicros: number
  readonly retryAfterSeconds?: number
}

export interface ThreadBudgetConstraint {
  readonly limitMicros: number
  readonly siblingJobIds: readonly Id<"job">[]
  readonly conversationId?: Id<"cnv">
}

export interface UsageReserveOptions {
  readonly threadBudget?: ThreadBudgetConstraint
}

export interface ReservationWarning {
  readonly scope: "workspace" | "user" | "api_key"
  readonly scopeId: string
  readonly period: "day" | "month"
  readonly limitMicros: number
  readonly projectedMicros: number
}

export interface ReservationGranted {
  readonly ok: true
  readonly reservation: UsageReservation
  readonly warnings?: readonly ReservationWarning[]
}

export type ReserveResult = ReservationGranted | BudgetDenied

export interface CallRecord {
  readonly id: Id<"ldg">
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr"> | null
  readonly apiKeyId: Id<"key"> | null
  readonly jobId: Id<"job"> | null
  readonly askId: Id<"ask"> | null
  readonly requestId: string
  readonly task: Task
  readonly source: GatewaySource
  readonly ruleTableVersion: string
  readonly ruleId: string
  readonly modelRequested: string
  readonly modelActual: string | null
  readonly providerActual: string | null
  readonly fallbackReason: FallbackReason | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly images: number | null
  readonly audioMs: number | null
  readonly latencyMs: number | null
  readonly cacheHit: boolean
  readonly cacheKey: string | null
  readonly promptSha: string | null
  readonly schemaSha: string | null
  readonly costMicros: number
  readonly costSource: CostSource
  readonly status: LedgerStatus
  readonly createdAt: string
}

export interface UsageMeter {
  reserve(
    principal: Principal,
    jobId: Id<"job"> | null,
    task: Task,
    estimateMicros: number,
    options?: UsageReserveOptions,
  ): Promise<ReserveResult>
  recordHop(reservation: UsageReservation, call: CallRecord): Promise<void>
  settle(reservation: UsageReservation, call: CallRecord): Promise<void>
  release(reservation: UsageReservation): Promise<void>
  reapExpired(): Promise<number>
}

export type DispatchOutcomeKind = "settled" | "failed" | "canceled" | "unknown"

export interface GatewayCallOptions {
  readonly signal: AbortSignal
  readonly reservation: UsageReservation
  readonly reserveAttempt?: () => Promise<ReserveResult>
  readonly onBeforeDispatch?: (info: {
    readonly reservation: UsageReservation
    readonly decision: RouteDecision
    readonly model?: string
    readonly attemptNo: number
  }) => Promise<void>
  readonly onDispatchOutcome?: (info: {
    readonly reservation: UsageReservation
    readonly outcome: DispatchOutcomeKind
  }) => Promise<void>
  readonly source?: GatewaySource
  readonly requestId?: string
  readonly askId?: Id<"ask"> | null
  readonly deadlineMs?: number
}

export interface Gateway {
  route(req: RouteRequest): RouteDecision
  call<T>(
    req: RouteRequest,
    payload: ModelPayload,
    parse: (raw: unknown) => T,
    options: GatewayCallOptions,
  ): Promise<{ readonly value: T; readonly record: CallRecord }>
}

export interface TransportRequest {
  readonly task: Task
  readonly model: string
  readonly ruleId: string
  readonly rowVersion: string
  readonly tableVersion: string
  readonly privacy: PrivacyLevel
  readonly provider: RouteDecision["provider"]
  readonly params: RouteDecision["params"]
  readonly payload: ModelPayload
  readonly inputSha256: string
  readonly cacheKey: string
  readonly hopIndex: number
}

export interface TransportResponse {
  readonly payload: unknown
  readonly actualModel: string
  readonly actualProvider: string
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly audioMs?: number | null
  readonly providerCostUsd: number | null
  readonly latencyMs: number
  readonly cacheHit?: boolean
}

export interface TransportContext {
  readonly signal: AbortSignal
  readonly clock: GatewayClock
  readonly deadlineAt?: number
}

export interface GatewayTransport {
  send(req: TransportRequest, ctx: TransportContext): Promise<TransportResponse>
}

export type GatewayErrorCode =
  | "policy"
  | "capability_unavailable"
  | "gateway_timeout"
  | "canceled"
  | "schema_invalid"
  | "provider_error"
  | "stale_recording"

export class GatewayError extends Error {
  readonly code: GatewayErrorCode
  readonly fallbackReason?: FallbackReason

  constructor(
    code: GatewayErrorCode,
    message: string,
    options?: { readonly fallbackReason?: FallbackReason; readonly cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = "GatewayError"
    this.code = code
    this.fallbackReason = options?.fallbackReason
  }
}
