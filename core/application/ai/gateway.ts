import type { Hasher, IdGen } from "../../domain/ids"
import { setTimeout as sleep } from "node:timers/promises"
import { AskCap, RetryableAttemptError, type AskCallOptions, type AskTransportContext } from "../ask/attempts"
import { canonicalizeJcs } from "../../domain/ai/jcs"
import { route, RouteError, type RouteDecision, type RouteRequest } from "../../domain/ai/route"
import type { ValidatedRuleTable } from "../../domain/ai/rule-table"
import {
  GatewayError,
  WEB_GATEWAY_DEADLINE_MS,
  type CallRecord,
  type FallbackReason,
  type Gateway,
  type GatewayClock,
  type GatewaySource,
  type GatewayTransport,
  type LedgerStatus,
  type ModelPayload,
  type UsageMeter,
} from "../ports/gateway"
import { resolveCallCost } from "../usage/ledger"

export { WEB_GATEWAY_DEADLINE_MS }

export interface CreateGatewayDeps {
  readonly table: ValidatedRuleTable
  readonly transport: GatewayTransport
  readonly meter: UsageMeter
  readonly hasher: Hasher
  readonly clock: GatewayClock
  readonly idGen: IdGen
  readonly role?: "web" | "worker"
  readonly deadlineMs?: number
}

function serializePayloadForHash(payload: ModelPayload): string {
  if (payload.kind === "stt") {
    return JSON.stringify({
      kind: "stt",
      mimeType: payload.mimeType ?? "audio/wav",
      language: payload.language ?? null,
      bytesBase64: Buffer.from(payload.audioBytes).toString("base64"),
    })
  }
  return JSON.stringify(payload)
}

function computeCacheKeys(decision: RouteDecision, payload: ModelPayload, hasher: Hasher) {
  const inputSha256 = hasher.sha256(serializePayloadForHash(payload))
  const fingerprint = hasher.sha256(
    canonicalizeJcs({
      task: decision.task,
      rowVersion: decision.rowVersion,
      model: decision.model,
      promptSha: decision.promptSha256 ?? payload.promptSha ?? "",
      schemaSha: decision.schemaSha256 ?? payload.schemaSha ?? "",
      rendererVersion: payload.kind === "chat" ? (payload.rendererVersion ?? "") : "",
      dpi: payload.kind === "chat" ? (payload.dpi ?? 0) : 0,
    }),
  )
  // V33: cache_key is always sha256(fingerprint, input_sha256), never raw input_sha256
  return { inputSha256, cacheKey: hasher.sha256(`${fingerprint}:${inputSha256}`) }
}

const NON_FALLBACK_REASONS = new Set<FallbackReason>(["policy", "budget"])

function classifyError(err: unknown): {
  readonly fallbackReason: FallbackReason
  readonly status: LedgerStatus
  readonly shouldFallback: boolean
} {
  if (err instanceof GatewayError) {
    const nonFallback = err.code === "policy" || err.code === "capability_unavailable" || err.code === "stale_recording"
    if (nonFallback) return { fallbackReason: err.fallbackReason ?? "policy", status: "error", shouldFallback: false }
    if (err.code === "canceled") return { fallbackReason: "timeout", status: "canceled", shouldFallback: false }
    if (err.code === "gateway_timeout") return { fallbackReason: "timeout", status: "error", shouldFallback: false }
    const fallbackReason = err.fallbackReason ?? "http_5xx"
    return { fallbackReason, status: "error", shouldFallback: !NON_FALLBACK_REASONS.has(fallbackReason) }
  }
  const reason = err && typeof err === "object" && "fallbackReason" in err
    ? (err as { readonly fallbackReason?: FallbackReason }).fallbackReason
    : undefined
  const fallbackReason = reason ?? "http_5xx"
  return { fallbackReason, status: "error", shouldFallback: !NON_FALLBACK_REASONS.has(fallbackReason) }
}

interface HopContext {
  readonly deps: CreateGatewayDeps
  readonly req: RouteRequest
  readonly decision: RouteDecision
  readonly payload: ModelPayload
  readonly options: AskCallOptions
  readonly source: GatewaySource
  readonly inputSha256: string
  readonly cacheKey: string
  readonly deadlineAt: number | undefined
}

interface LedgerOutcomeFields {
  readonly actualModel: string | null
  readonly actualProvider: string | null
  readonly fallbackReason: FallbackReason | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly audioMs: number | null
  readonly latencyMs: number
  readonly cacheHit: boolean
  readonly costMicros: number
  readonly costSource: "provider" | "estimated"
  readonly status: LedgerStatus
}

function buildLedgerRecord(ctx: HopContext, fields: LedgerOutcomeFields): CallRecord {
  const { deps, req, decision, options, source, cacheKey, payload } = ctx
  return {
    id: deps.idGen.next("ldg"), workspaceId: req.workspaceId, userId: options.reservation.userId,
    apiKeyId: options.reservation.apiKeyId, jobId: req.jobId ?? options.reservation.jobId,
    askId: options.askId ?? null, requestId: options.requestId ?? "req-internal",
    task: req.task, source, ruleTableVersion: decision.tableVersion, ruleId: decision.ruleId,
    modelRequested: decision.model, modelActual: fields.actualModel, providerActual: fields.actualProvider,
    fallbackReason: fields.fallbackReason, inputTokens: fields.inputTokens, outputTokens: fields.outputTokens,
    images: req.inputs.imageCount ?? null, audioMs: fields.audioMs, latencyMs: fields.latencyMs,
    cacheHit: fields.cacheHit, cacheKey,
    promptSha: decision.promptSha256 ?? payload.promptSha ?? null,
    schemaSha: decision.schemaSha256 ?? payload.schemaSha ?? null,
    costMicros: fields.costMicros, costSource: fields.costSource, status: fields.status,
    createdAt: deps.clock.now().toISOString(),
  }
}

function isDeadlinePassed(ctx: HopContext): boolean {
  return ctx.deadlineAt !== undefined && ctx.deps.clock.now().getTime() >= ctx.deadlineAt
}

class RecordedSchemaInvalidError extends GatewayError {
  readonly settledHold: boolean

  constructor(cause: unknown, settledHold: boolean) {
    super("schema_invalid", "Model output failed schema validation", { fallbackReason: "schema_invalid", cause })
    this.settledHold = settledHold
  }
}

function hasHttpStatus(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  if ("status" in err && typeof (err as { readonly status?: unknown }).status === "number") return true
  if ("cause" in err && (err as { readonly cause?: unknown }).cause !== undefined) {
    return hasHttpStatus((err as { readonly cause?: unknown }).cause)
  }
  return false
}

function isUnknownDispatchOutcome(err: unknown): boolean {
  if (err instanceof GatewayError) {
    if (err.code === "policy" || err.code === "capability_unavailable" || err.code === "stale_recording") return false
    if (err.code === "gateway_timeout" || err.code === "canceled" || err.fallbackReason === "timeout") return true
    if (hasHttpStatus(err)) return false
    return true
  }
  return !hasHttpStatus(err)
}

async function runSingleHop<T>(
  ctx: HopContext,
  hop: { readonly model: string; readonly hopIndex: number; readonly priorFallbackReason: FallbackReason | null; readonly retryIndex?: number; readonly attemptNo: number },
  parse: (raw: unknown) => T,
): Promise<{ readonly value: T; readonly record: CallRecord }> {
  if (ctx.options.onBeforeDispatch) {
    await ctx.options.onBeforeDispatch({
      reservation: ctx.options.reservation,
      decision: ctx.decision, model: hop.model,
      attemptNo: hop.attemptNo,
    })
  }
  const hopStartMs = ctx.deps.clock.now().getTime()
  const transportContext: AskTransportContext = {
    signal: ctx.options.signal, clock: ctx.deps.clock, deadlineAt: ctx.deadlineAt, retryIndex: hop.retryIndex,
  }
  let response: Awaited<ReturnType<GatewayTransport["send"]>>
  try {
    response = await ctx.deps.transport.send(
      {
        task: ctx.req.task, model: hop.model, ruleId: ctx.decision.ruleId, rowVersion: ctx.decision.rowVersion,
        tableVersion: ctx.decision.tableVersion, privacy: ctx.req.constraints.privacy,
        provider: ctx.decision.provider, params: ctx.decision.params, payload: ctx.payload,
        inputSha256: ctx.inputSha256, cacheKey: ctx.cacheKey, hopIndex: hop.hopIndex,
      },
      transportContext,
    )
  } catch (sendErr) {
    if (ctx.options.onDispatchOutcome) {
      if (isUnknownDispatchOutcome(sendErr)) {
        await ctx.options.onDispatchOutcome({ reservation: ctx.options.reservation, outcome: "unknown" })
        throw new GatewayError("policy", "Unknown dispatch outcome quarantined for reconciliation", {
          fallbackReason: "policy",
          cause: sendErr,
        })
      }
      await ctx.options.onDispatchOutcome({ reservation: ctx.options.reservation, outcome: "failed" })
    }
    throw sendErr
  }

  const latencyMs = Math.max(0, response.latencyMs || ctx.deps.clock.now().getTime() - hopStartMs)
  const { costMicros, costSource } = resolveCallCost({
    providerCostUsd: response.providerCostUsd, inputTokens: response.inputTokens,
    outputTokens: response.outputTokens, audioMs: response.audioMs ?? null,
    price: ctx.deps.table.pricesById.get(hop.model), costCeilingUsd: ctx.decision.costCeilingUsd,
  })
  const baseFields = {
    actualModel: response.actualModel, actualProvider: response.actualProvider,
    inputTokens: response.inputTokens, outputTokens: response.outputTokens,
    audioMs: response.audioMs ?? null, latencyMs, cacheHit: response.cacheHit === true,
    costMicros, costSource,
  }

  let value: T
  try {
    value = parse(response.payload)
  } catch (parseErr) {
    const errorRec = buildLedgerRecord(ctx, { ...baseFields, fallbackReason: "schema_invalid", status: "error" })
    if (ctx.options.reserveAttempt) {
      await ctx.deps.meter.settle(ctx.options.reservation, errorRec)
      await ctx.options.onDispatchOutcome?.({ reservation: ctx.options.reservation, outcome: "settled" })
      throw new RecordedSchemaInvalidError(parseErr, true)
    }
    await ctx.deps.meter.recordHop(ctx.options.reservation, errorRec)
    throw new RecordedSchemaInvalidError(parseErr, false)
  }

  const record = buildLedgerRecord(ctx, { ...baseFields, fallbackReason: hop.priorFallbackReason, status: "ok" })
  await ctx.deps.meter.settle(ctx.options.reservation, record)
  await ctx.options.onDispatchOutcome?.({ reservation: ctx.options.reservation, outcome: "settled" })
  return { value, record }
}

async function acquireNextAttemptHold(ctx: HopContext): Promise<HopContext> {
  if (!ctx.options.reserveAttempt) return ctx
  const held = await ctx.options.reserveAttempt()
  if (!held.ok) throw new AskCap("budget")
  return { ...ctx, options: { ...ctx.options, reservation: held.reservation } }
}

async function handleHopFailure(
  ctx: HopContext,
  info: { readonly err: unknown; readonly model: string; readonly hopStartMs: number; readonly isLastHop: boolean },
): Promise<FallbackReason> {
  const { err, model, hopStartMs, isLastHop } = info
  if (err instanceof RecordedSchemaInvalidError) {
    if (isDeadlinePassed(ctx)) {
      if (!err.settledHold) await ctx.deps.meter.release(ctx.options.reservation)
      throw new GatewayError("gateway_timeout", "Web gateway deadline exceeded", { fallbackReason: "timeout", cause: err })
    }
    if (isLastHop) {
      if (!err.settledHold) await ctx.deps.meter.release(ctx.options.reservation)
      throw err
    }
    return "schema_invalid"
  }
  if (err instanceof GatewayError && (err.code === "policy" || err.code === "stale_recording")) {
    await ctx.deps.meter.release(ctx.options.reservation)
    throw err
  }
  const classified = classifyError(err)
  const errorRec = buildLedgerRecord(ctx, {
    actualModel: model, actualProvider: ctx.decision.provider.order[0] ?? null,
    fallbackReason: classified.fallbackReason, inputTokens: null, outputTokens: null, audioMs: null,
    latencyMs: Math.max(0, ctx.deps.clock.now().getTime() - hopStartMs), cacheHit: false,
    costMicros: 0, costSource: "estimated", status: classified.status,
  })
  await ctx.deps.meter.recordHop(ctx.options.reservation, errorRec)

  if (isDeadlinePassed(ctx)) {
    await ctx.deps.meter.release(ctx.options.reservation)
    throw new GatewayError("gateway_timeout", "Web gateway deadline exceeded", { fallbackReason: "timeout", cause: err })
  }
  if (!classified.shouldFallback || isLastHop) {
    await ctx.deps.meter.release(ctx.options.reservation)
    throw err
  }
  if (ctx.options.reserveAttempt) {
    await ctx.deps.meter.release(ctx.options.reservation)
  }
  return classified.fallbackReason
}

async function waitForRetry(ctx: HopContext, delayMs: number) {
  const remainingMs = (ctx.deadlineAt ?? Infinity) - ctx.deps.clock.now().getTime()
  const delay = Math.max(0, Math.min(delayMs, remainingMs))
  if (ctx.deps.clock.sleep) await ctx.deps.clock.sleep(delay, ctx.options.signal)
  else await sleep(delay, undefined, { signal: ctx.options.signal })
}

async function executeCall<T>(
  initialCtx: HopContext,
  parse: (raw: unknown) => T,
): Promise<{ readonly value: T; readonly record: CallRecord }> {
  const candidates = [initialCtx.decision.model, ...initialCtx.decision.fallbacks]
  let ctx = initialCtx
  let priorFallbackReason: FallbackReason | null = null
  const limits = ctx.options.attemptLimits
  let attempts = 0
  let retries = 0

  for (let hopIndex = 0; hopIndex < candidates.length;) {
    const model = candidates[hopIndex]
    if (ctx.options.signal.aborted) {
      if (limits) {
        await ctx.deps.meter.release(ctx.options.reservation)
        throw new GatewayError("canceled", "Ask canceled before dispatch")
      }
      const canceledRec = buildLedgerRecord(ctx, {
        actualModel: model, actualProvider: ctx.decision.provider.order[0] ?? null,
        fallbackReason: priorFallbackReason, inputTokens: null, outputTokens: null, audioMs: null,
        latencyMs: 0, cacheHit: false, costMicros: 0, costSource: "estimated", status: "canceled",
      })
      await ctx.deps.meter.recordHop(ctx.options.reservation, canceledRec)
      await ctx.deps.meter.release(ctx.options.reservation)
      throw new GatewayError("canceled", "Gateway call canceled")
    }
    if (isDeadlinePassed(ctx)) {
      await ctx.deps.meter.release(ctx.options.reservation)
      throw new GatewayError("gateway_timeout", "Web gateway deadline exceeded", { fallbackReason: "timeout" })
    }
    const hopStartMs = ctx.deps.clock.now().getTime()
    attempts++
    try {
      return await runSingleHop(ctx, { model, hopIndex, priorFallbackReason, retryIndex: limits ? retries : undefined, attemptNo: attempts }, parse)
    } catch (err) {
      const retry = limits && err instanceof RetryableAttemptError
      priorFallbackReason = await handleHopFailure(ctx, { err, model, hopStartMs, isLastHop: !retry && hopIndex === candidates.length - 1 })
      if (limits && attempts >= limits.remainingCalls) throw new AskCap("model_calls")
      if (!retry) {
        hopIndex++
        ctx = await acquireNextAttemptHold(ctx)
        continue
      }
      if (retries >= limits.maxRetries) throw new AskCap("retries")
      retries++
      await waitForRetry(ctx, err.delayMs)
      ctx = await acquireNextAttemptHold(ctx)
    }
  }
  await ctx.deps.meter.release(ctx.options.reservation)
  throw new GatewayError("provider_error", "All gateway hops failed")
}

export function createGateway(deps: CreateGatewayDeps): Gateway {
  const defaultDeadlineMs = deps.deadlineMs ?? (deps.role === "web" ? WEB_GATEWAY_DEADLINE_MS : undefined)

  const callImpl: Gateway["call"] = async (...args) => {
    const [req, payload, parse, options] = args
    let decision: RouteDecision
    try {
      decision = route(deps.table, req)
    } catch (err) {
      await deps.meter.release(options.reservation)
      throw err instanceof RouteError ? new GatewayError(err.code, err.message, { fallbackReason: "policy", cause: err }) : err
    }
    const { inputSha256, cacheKey } = computeCacheKeys(decision, payload, deps.hasher)
    const effectiveDeadlineMs = options.deadlineMs ?? defaultDeadlineMs
    const deadlineAt = effectiveDeadlineMs === undefined ? undefined : deps.clock.now().getTime() + effectiveDeadlineMs
    const ctx: HopContext = {
      deps, req, decision, payload, options,
      source: options.source ?? (deps.role === "worker" ? "job" : "web"),
      inputSha256, cacheKey, deadlineAt,
    }
    return executeCall(ctx, parse)
  }

  return {
    route: (req) => route(deps.table, req),
    call: callImpl,
  }
}
