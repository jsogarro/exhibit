import type { PrivacyLevel } from "../../domain/ai/privacy"
import { RouteError, type RouteDecision, type RouteRequest } from "../../domain/ai/route"
import type { Id } from "../../domain/ids"
import type { Gateway } from "../ports/gateway"

const EMBED_CHARS_PER_TOKEN = 4

export function estimateInputTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / EMBED_CHARS_PER_TOKEN))
}

export function truncateToTokenLimit(text: string, maxInputTokens: number): string {
  const maxChars = Math.max(1, maxInputTokens) * EMBED_CHARS_PER_TOKEN
  if (text.length <= maxChars) return text
  const lastCode = text.charCodeAt(maxChars - 1)
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars
  return text.slice(0, end)
}

export interface PreparedEmbedTextRoute {
  readonly decision: RouteDecision
  readonly routeReq: RouteRequest
  readonly texts: readonly string[]
}

export function prepareEmbedTextRoute(params: {
  readonly gateway: Gateway
  readonly workspaceId: Id<"ws">
  readonly privacy: PrivacyLevel
  readonly maxCostUsd: number
  readonly texts: readonly string[]
}): PreparedEmbedTextRoute {
  const baseReq = {
    workspaceId: params.workspaceId,
    task: "embed.text" as const,
    constraints: { privacy: params.privacy, maxCostUsd: params.maxCostUsd },
    jobId: null,
  }
  const maxEstTokens =
    params.texts.length === 0 ? 1 : Math.max(...params.texts.map(estimateInputTokens))
  const initialReq: RouteRequest = { ...baseReq, inputs: { approxInputTokens: maxEstTokens } }

  try {
    return { decision: params.gateway.route(initialReq), routeReq: initialReq, texts: params.texts }
  } catch (err) {
    if (!(err instanceof RouteError) || maxEstTokens <= 1) throw err
    const probe = params.gateway.route({ ...baseReq, inputs: { approxInputTokens: 1 } })
    const limit = probe.maxInputTokens
    if (limit === undefined || limit < 1 || maxEstTokens <= limit) throw err
    const truncated = params.texts.map((text) => truncateToTokenLimit(text, limit))
    const cappedTokens = Math.max(...truncated.map(estimateInputTokens))
    const cappedReq: RouteRequest = { ...baseReq, inputs: { approxInputTokens: cappedTokens } }
    return { decision: params.gateway.route(cappedReq), routeReq: cappedReq, texts: truncated }
  }
}
