import type { CanonicalWarning } from "../../domain/canonical/page.schema"
import { parseDetections, responseStatus } from "../../domain/extraction/stage1/parse"
import {
  computePromptSha,
  computeSchemaSha,
  EXTRACTION_JSON_SCHEMA,
  EXTRACTION_PROMPT,
  EXTRACTION_SYSTEM_INSTRUCTION,
  RENDER_DPI,
  type DetectedItem,
} from "../../domain/extraction/stage1/prompt"
import type { Id } from "../../domain/ids"
import { reserveStage1PageCall } from "../ingest/budget"
import { GatewayError } from "../ports/gateway"
import { computeExtractorFingerprint } from "./index"
import type { ExtractVersionInput, Stage1Deps } from "./stage1-types"

export const DEFAULT_RENDERER_VERSION = "poppler-v1"

export interface Stage1ModelOutput {
  readonly status: "ok" | "partial" | "refused" | "failed"
  readonly items: readonly DetectedItem[]
  readonly dropped: number
  readonly warnings: readonly CanonicalWarning[]
  readonly failureReason: string | null
}

interface RawChatParsed {
  readonly text: string | undefined
  readonly finishReason: string | undefined
  readonly blockReason: string | undefined
}

function readOptionalString(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  const val = obj?.[key]
  return typeof val === "string" ? val : undefined
}

function normalizeFinishReason(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const upper = raw.trim().toUpperCase()
  if (upper.length === 0) return undefined
  if (upper === "CONTENT_FILTER") return "SAFETY"
  if (upper === "LENGTH") return "MAX_TOKENS"
  return upper
}

export function extractChatTextAndFinish(payload: unknown): RawChatParsed {
  if (!payload || typeof payload !== "object") {
    return { text: undefined, finishReason: undefined, blockReason: undefined }
  }
  const obj = payload as Record<string, unknown>
  if (
    typeof obj.text === "string" ||
    typeof obj.blockReason === "string" ||
    typeof obj.finishReason === "string"
  ) {
    return {
      text: readOptionalString(obj, "text"),
      finishReason: normalizeFinishReason(readOptionalString(obj, "finishReason")) ?? "STOP",
      blockReason: readOptionalString(obj, "blockReason"),
    }
  }
  const choices = Array.isArray(obj.choices) ? obj.choices : []
  const first = choices[0] as Record<string, unknown> | undefined
  const message = first?.message as Record<string, unknown> | undefined
  const finishReason = normalizeFinishReason(readOptionalString(first, "finish_reason")) ?? "STOP"
  return {
    text: readOptionalString(message, "content"),
    finishReason,
    blockReason: undefined,
  }
}

function interpretRawResponse(rawResp: RawChatParsed): Stage1ModelOutput {
  const st = responseStatus(rawResp)
  if (st === "blocked" || st === "safety") {
    return { status: "refused", items: [], dropped: 0, warnings: [], failureReason: st }
  }
  if (st !== "ok" || !rawResp.text) {
    return { status: "failed", items: [], dropped: 0, warnings: [], failureReason: st }
  }
  try {
    const parsed = parseDetections(rawResp.text)
    const warnings: CanonicalWarning[] = parsed.warnings.map((w) => ({
      pageNo: 1,
      ordinal: w.ordinal,
      reason: w.reason,
      message: w.message,
    }))
    return {
      status: warnings.length > 0 ? "partial" : "ok",
      items: parsed.items,
      dropped: parsed.dropped,
      warnings,
      failureReason: null,
    }
  } catch (parseErr) {
    const reason =
      parseErr instanceof Error && "reason" in parseErr && typeof parseErr.reason === "string"
        ? parseErr.reason
        : "malformed_json"
    return { status: "failed", items: [], dropped: 0, warnings: [], failureReason: reason }
  }
}

export function resolveStage1RouteInfo(deps: Stage1Deps, workspaceId: Id<"ws">, jobId: Id<"job">) {
  const decision = deps.gateway.route({
    workspaceId,
    jobId,
    task: "extract.page.detect",
    inputs: {
      imageCount: 1,
      approxInputTokens: 1_500,
      approxOutputTokens: 500,
      requiredCapabilities: ["vision", "json_schema"],
    },
    constraints: {
      privacy: deps.privacyLevel,
      maxCostUsd: 1,
    },
  })
  const promptSha = computePromptSha(deps.hasher)
  const schemaSha = computeSchemaSha(deps.hasher)
  const rendererVersion = deps.rendererVersion ?? DEFAULT_RENDERER_VERSION
  const extractorFingerprint = computeExtractorFingerprint(
    {
      task: "extract.page.detect",
      rowVersion: decision.rowVersion,
      model: decision.model,
      promptSha,
      schemaSha,
      rendererVersion,
      dpi: RENDER_DPI,
    },
    deps.hasher,
  )
  const estimateMicros = Math.max(1_000, Math.round(decision.costCeilingUsd * 1_000_000))
  return { decision, promptSha, schemaSha, rendererVersion, extractorFingerprint, estimateMicros }
}

function buildStage1ChatPayload(params: {
  readonly jpegBytes: Uint8Array
  readonly promptSha: string
  readonly schemaSha: string
  readonly rendererVersion: string
}) {
  const b64 = Buffer.from(params.jpegBytes).toString("base64")
  return {
    kind: "chat" as const,
    messages: [
      { role: "system" as const, content: EXTRACTION_SYSTEM_INSTRUCTION },
      {
        role: "user" as const,
        content: [
          { type: "image_url" as const, image_url: { url: `data:image/jpeg;base64,${b64}` } },
          { type: "text" as const, text: EXTRACTION_PROMPT },
        ],
      },
    ],
    responseFormat: {
      type: "json_schema" as const,
      json_schema: { name: "stage1_detections", schema: EXTRACTION_JSON_SCHEMA },
    },
    promptSha: params.promptSha,
    schemaSha: params.schemaSha,
    rendererVersion: params.rendererVersion,
    dpi: RENDER_DPI,
  }
}

export async function callStage1Model(params: {
  readonly deps: Stage1Deps
  readonly input: ExtractVersionInput
  readonly jpegBytes: Uint8Array
  readonly promptSha: string
  readonly schemaSha: string
  readonly rendererVersion: string
  readonly estimateMicros: number
}): Promise<Stage1ModelOutput> {
  const { deps, input } = params
  const reservation = await reserveStage1PageCall({
    meter: deps.usageMeter,
    principal: { kind: "share", linkId: "shr_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: input.workspaceId },
    jobId: input.jobId,
    estimateMicros: params.estimateMicros,
  })
  const routeReq = {
    workspaceId: input.workspaceId,
    jobId: input.jobId,
    task: "extract.page.detect" as const,
    inputs: {
      imageCount: 1,
      approxInputTokens: 1_500,
      approxOutputTokens: 500,
      requiredCapabilities: ["vision", "json_schema"] as const,
    },
    constraints: { privacy: deps.privacyLevel, maxCostUsd: 1 },
  }
  try {
    const { value: rawResp } = await deps.gateway.call(
      routeReq,
      buildStage1ChatPayload(params),
      (raw) => extractChatTextAndFinish(raw),
      { signal: input.signal, reservation, source: "job", requestId: input.jobId },
    )
    return interpretRawResponse(rawResp)
  } catch (err) {
    if (err instanceof GatewayError && err.code === "schema_invalid") {
      return { status: "failed", items: [], dropped: 0, warnings: [], failureReason: err.message.slice(0, 120) }
    }
    throw err
  }
}
