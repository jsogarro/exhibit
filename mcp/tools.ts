import { z } from "zod"

import type { Principal } from "../core/application/local/principal"
import type { SseHub } from "../core/application/local/sse-hub"
import type { Services } from "../core/compose"
import type { AnyRouteDef, TxRunner } from "../http/route"

const FORBIDDEN_INPUT_NAME_RE = /(?:path|file|url|uri|href)/i

/**
 * Document-derived output fields tagged x-untrusted (spec §8.2, AC-58).
 * Checked against tests/contract/mcp-untrusted.snapshot.json.
 */
export const UNTRUSTED_OUTPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  get_item: ["title", "summary"],
  get_item_source: ["documentTitle", "locator"],
  list_documents: ["data[].title", "data[].locator"],
  search_items: [
    "data[].documentTitle",
    "data[].title",
    "data[].caption",
    "data[].summary",
    "groups[].documentTitle",
    "groups[].hits[].documentTitle",
    "groups[].hits[].title",
    "groups[].hits[].caption",
    "groups[].hits[].summary",
  ],
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).toSorted()) {
      const v = record[key]
      if (v !== undefined) out[key] = canonicalize(v)
    }
    return out
  }
  return value
}

function schemaToJson(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k !== "$schema") rest[k] = v
  }
  return canonicalize(rest) as Record<string, unknown>
}

export interface McpToolEntry {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
  readonly scope: AnyRouteDef["scope"]
  readonly route: AnyRouteDef
  readonly inputSchema: Record<string, unknown>
  readonly untrustedFields: readonly string[]
}

function collectSchemaProps(
  schema: z.ZodType,
  forceRequired: boolean,
): { readonly entries: readonly [string, unknown][]; readonly required: readonly string[] } {
  const s = schemaToJson(schema)
  const props = (s.properties as Record<string, unknown> | undefined) ?? {}
  const reqSet = new Set((s.required as readonly string[] | undefined) ?? [])
  const entries: [string, unknown][] = []
  const required: string[] = []
  for (const key of Object.keys(props).toSorted()) {
    entries.push([key, props[key]])
    if (forceRequired || reqSet.has(key)) required.push(key)
  }
  return { entries, required }
}

function buildToolInputSchema(def: AnyRouteDef): Record<string, unknown> {
  if (def.body) return schemaToJson(def.body)
  const properties: Record<string, unknown> = {}
  const reqSet = new Set<string>()
  const sources: readonly { readonly schema?: z.ZodType; readonly forceRequired: boolean }[] = [
    { schema: def.params, forceRequired: true },
    { schema: def.query, forceRequired: false },
  ]
  for (const src of sources) {
    if (!src.schema) continue
    const collected = collectSchemaProps(src.schema, src.forceRequired)
    for (const [k, v] of collected.entries) properties[k] = v
    for (const k of collected.required) reqSet.add(k)
  }
  const required = Array.from(reqSet).toSorted()
  return canonicalize({
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  }) as Record<string, unknown>
}

function assertNoForbiddenInputs(toolName: string, inputSchema: Record<string, unknown>): void {
  const props = (inputSchema.properties as Record<string, unknown> | undefined) ?? {}
  for (const propName of Object.keys(props)) {
    if (FORBIDDEN_INPUT_NAME_RE.test(propName)) {
      throw new Error(`MCP tool "${toolName}" exposes forbidden input property "${propName}"`)
    }
  }
}

export function buildMcpToolRegistry(routes: readonly AnyRouteDef[]): readonly McpToolEntry[] {
  const entries: McpToolEntry[] = []
  for (const def of routes) {
    if (!def.mcp) continue
    // v1 MCP exposes ONLY read-only tools and ask (spec §8.2, AC-58)
    const isReadOnly = def.mcp.readOnly && def.scope === "read"
    const isAsk = def.scope === "ask"
    if (!isReadOnly && !isAsk) continue

    const inputSchema = buildToolInputSchema(def)
    assertNoForbiddenInputs(def.mcp.name, inputSchema)
    entries.push({
      name: def.mcp.name,
      description: `${def.method} ${def.path} (${def.operationId})`,
      readOnly: isReadOnly,
      scope: def.scope,
      route: def,
      inputSchema,
      untrustedFields: UNTRUSTED_OUTPUT_FIELDS[def.mcp.name] ?? [],
    })
  }
  return entries.toSorted((a, b) => a.name.localeCompare(b.name))
}

const NOOP_TX: TxRunner = () => Promise.reject(new Error("MCP read-only tool cannot open a write transaction"))

function extractSchemaValues(
  schema: z.ZodType,
  args: Readonly<Record<string, unknown>>,
  stringifyNumbers: boolean,
): Record<string, unknown> {
  const json = schemaToJson(schema)
  const keys = Object.keys((json.properties as Record<string, unknown> | undefined) ?? {})
  const raw: Record<string, unknown> = {}
  for (const k of keys) {
    const val = args[k]
    if (k in args && val !== undefined) {
      raw[k] = stringifyNumbers && typeof val === "number" ? String(val) : val
    }
  }
  return schema.parse(raw) as Record<string, unknown>
}

export async function invokeMcpTool(params: {
  readonly tools: readonly McpToolEntry[]
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly principal: Principal
  readonly services: Services
  readonly sseHub: SseHub
  readonly requestId: string
}): Promise<{ readonly data: unknown; readonly untrustedFields: readonly string[] }> {
  const tool = params.tools.find((t) => t.name === params.name)
  if (!tool) throw new Error(`Unknown MCP tool: ${params.name}`)

  const def = tool.route
  const parsedBody = def.body ? def.body.parse(params.args) : undefined
  const parsedParams = !def.body && def.params ? extractSchemaValues(def.params, params.args, false) : {}
  const parsedQuery = !def.body && def.query ? extractSchemaValues(def.query, params.args, true) : {}

  const out = await def.handler({
    principal: params.principal,
    params: parsedParams,
    query: parsedQuery,
    body: parsedBody,
    requestId: params.requestId,
    services: params.services,
    request: new Request(`http://127.0.0.1:3000${def.path}`, { method: def.method }),
    sseHub: params.sseHub,
    tx: NOOP_TX,
  })

  if ("rawResponse" in out) {
    throw new Error(`MCP tool "${params.name}" returned a raw binary response instead of JSON`)
  }
  return { data: out.body, untrustedFields: tool.untrustedFields }
}
