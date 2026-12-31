import { z } from "zod"
import type { PrivacyLevel } from "../../domain/ai/privacy"
import { route, RouteError, type RouteInputs, type RouteRequest } from "../../domain/ai/route"
import type { ValidatedRuleTable } from "../../domain/ai/rule-table"
import type { Id } from "../../domain/ids"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { Gateway, ModelPayload, UsageMeter } from "../ports/gateway"
import { BudgetExhaustedError } from "../usage/caps"
import { resolveSpeech, type SpeechLibrary } from "./content"
import type { SpeechSubject } from "./subject"

type Modality = "stt" | "tts"

function requestFor(workspaceId: Id<"ws">, privacy: PrivacyLevel, task: Modality): RouteRequest {
  return { workspaceId, task, inputs: {}, constraints: { privacy, maxCostUsd: Number.MAX_VALUE }, jobId: null }
}

function eligible(select: Gateway["route"], request: RouteRequest) {
  try {
    return select(request)
  } catch (error) {
    if (error instanceof RouteError) return null
    throw error
  }
}

export function speechCapabilities(table: ValidatedRuleTable, workspace: Id<"ws">, privacy: PrivacyLevel) {
  const has = (task: Modality) => eligible(req => route(table,req), requestFor(workspace, privacy, task)) !== null
  return { stt: has("stt"), tts: has("tts") }
}

interface SpeechContext {
  principal: Principal
  requestId: string
  signal: AbortSignal
}

const transcript = z.object({
  text: z.string(),
  language: z.string().nullable().default(null),
  confidence: z.number().nullable().default(null),
})
const recording = z.object({ audioBase64: z.string().min(1), contentType: z.string().regex(/^audio\//i) })

interface SpeechDependencies {
  gateway: Gateway
  meter: UsageMeter
  privacy: PrivacyLevel
  library: SpeechLibrary
}

export function createSpeechService(deps: SpeechDependencies) {
  async function call<T>(
    ctx: SpeechContext,
    model: { payload: Extract<ModelPayload, { kind: Modality }>; inputs: RouteInputs },
    parse: (raw: unknown) => T,
  ) {
    const { payload, inputs } = model
    const { workspaceId } = toWorkspaceScope(ctx.principal, ctx.requestId)
    const request = { ...requestFor(workspaceId, deps.privacy, payload.kind), inputs }
    const row = eligible(req => deps.gateway.route(req), request)
    if (!row) return { status: "unavailable" as const }
    const budget = await deps.meter.reserve(ctx.principal, null, payload.kind, Math.ceil(row.costCeilingUsd * 1e6))
    if (!budget.ok) throw new BudgetExhaustedError(budget)
    const result = await deps.gateway.call(request, payload, parse, {
      reservation: budget.reservation,
      signal: ctx.signal,
      requestId: ctx.requestId,
      source: "api",
    })
    return { status: "ok" as const, value: result.value }
  }
  return {
    transcribe(ctx: SpeechContext, audio: { bytes: Uint8Array; mime: string; seconds: number; filename: string }) {
      return call(
        ctx,
        {
          payload: { kind: "stt", audioBytes: audio.bytes, mimeType: audio.mime, filename: audio.filename },
          inputs: { audioSeconds: audio.seconds },
        },
        (raw) => transcript.parse(raw),
      )
    },
    async speak(ctx: SpeechContext, subject: SpeechSubject) {
      const { workspaceId } = toWorkspaceScope(ctx.principal, ctx.requestId)
      if (!eligible(req => deps.gateway.route(req), requestFor(workspaceId, deps.privacy, "tts")))
        return { status: "unavailable" as const }
      const input = await resolveSpeech(deps.library, ctx.principal, subject)
      if (!input) return { status: "missing" as const }
      return call(
        ctx,
        { payload: { kind: "tts", input }, inputs: { approxInputTokens: Math.ceil(input.length / 4) } },
        (raw) => recording.parse(raw),
      )
    },
  }
}
