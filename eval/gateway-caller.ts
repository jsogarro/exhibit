import type { Gateway, UsageMeter } from "../core/application/ports/gateway"
import type { LocalUserPrincipal } from "../core/application/local/principal"
import { extractChatTextAndFinish } from "../core/application/extraction-cache/stage1-model"
import type { PrivacyLevel } from "../core/domain/ai/privacy"
import type { ChartModelCaller, ChartModelCallRequest } from "./charts/types"
import type { TableModelCaller } from "./tables/methods"

export interface GatewayCallerDeps {
  readonly gateway: Gateway
  readonly meter: UsageMeter
  readonly principal: LocalUserPrincipal
  readonly privacy: PrivacyLevel
}

interface EvalCallRequest {
  readonly task: ChartModelCallRequest["task"] | "extract.table.cells"
  readonly prompt: string
  readonly imageDataUrl?: string
  readonly tools?: ChartModelCallRequest["tools"]
  readonly responseSchema?: ChartModelCallRequest["responseSchema"]
}

const APPROX_INPUT_TOKENS = 3_000
const APPROX_OUTPUT_TOKENS = 4_000

function parseModelJson(raw: unknown): unknown {
  const { text, finishReason } = extractChatTextAndFinish(raw)
  if (text === undefined) {
    return raw
  }
  try {
    return JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ""))
  } catch (err) {
    if (err instanceof SyntaxError) {
      // Fails every schema like null did, but the call log keeps why (a length cut-off shows as MAX_TOKENS).
      return { unparseable: true, finishReason, tail: text.slice(-200) }
    }
    throw err
  }
}

// The gateway chat payload has no native tool field, so Path I's helper tools become a oneOf json_schema
// over {name, arguments} and the reply is mapped back to a tool call.
function responseFormatFor(req: EvalCallRequest) {
  if (req.tools) {
    return { type: "json_schema" as const, json_schema: toolEnvelopeSchema(req.tools) }
  }
  if (req.responseSchema) {
    return { type: "json_schema" as const, json_schema: { name: req.responseSchema.name, strict: true, schema: req.responseSchema.schema } }
  }
  return { type: "json_object" as const }
}

function toolEnvelopeSchema(tools: NonNullable<ChartModelCallRequest["tools"]>): Record<string, unknown> {
  return {
    name: "path_i_tool_call",
    schema: {
      oneOf: tools.map((t) => ({
        type: "object",
        required: ["name", "arguments"],
        additionalProperties: false,
        properties: { name: { const: t.name }, arguments: t.schema },
      })),
    },
  }
}

async function callOnce(deps: GatewayCallerDeps, req: EvalCallRequest) {
  const routeReq = {
    workspaceId: deps.principal.workspaceId,
    task: req.task,
    inputs: {
      imageCount: req.imageDataUrl ? 1 : 0,
      approxInputTokens: APPROX_INPUT_TOKENS,
      approxOutputTokens: APPROX_OUTPUT_TOKENS,
      requiredCapabilities: ["vision", "json_schema"] as const,
    },
    constraints: { privacy: deps.privacy, maxCostUsd: 1 },
    jobId: null,
  }
  const decision = deps.gateway.route(routeReq)
  const reserved = await deps.meter.reserve(deps.principal, null, req.task, Math.ceil(decision.costCeilingUsd * 1_000_000))
  if (!reserved.ok) {
    throw new Error(`Spend reservation denied (${reserved.reason}) for ${req.task}`)
  }
  const content = [
    { type: "text" as const, text: req.prompt },
    ...(req.imageDataUrl ? [{ type: "image_url" as const, image_url: { url: req.imageDataUrl } }] : []),
  ]
  const payload = {
    kind: "chat" as const,
    messages: [{ role: "user" as const, content }],
    responseFormat: responseFormatFor(req),
  }
  const { value, record } = await deps.gateway.call(routeReq, payload, parseModelJson, {
    signal: AbortSignal.timeout(120_000),
    reservation: reserved.reservation,
    source: "job",
  })
  return { value, costUsd: record.costMicros / 1_000_000, latencyMs: record.latencyMs ?? 0 }
}

export function createGatewayCaller(deps: GatewayCallerDeps): ChartModelCaller {
  return {
    async call(req) {
      const { value, costUsd, latencyMs } = await callOnce(deps, req)
      if (req.tools) {
        const env = value as { name?: unknown; arguments?: unknown } | null
        const toolCalls = env && typeof env.name === "string" ? [{ name: env.name, arguments: env.arguments }] : []
        // With no tool call the reply is kept, so the call log shows what came back instead.
        return { toolCalls, ...(toolCalls.length === 0 ? { content: value } : {}), costUsd, latencyMs }
      }
      return { content: value, costUsd, latencyMs }
    },
  }
}

export function createGatewayTableCaller(deps: GatewayCallerDeps): TableModelCaller {
  return {
    async call(req) {
      const { value, costUsd, latencyMs } = await callOnce(deps, { task: "extract.table.cells", prompt: req.prompt, imageDataUrl: req.imageDataUrl })
      return { content: value, costUsd, latencyMs }
    },
  }
}
