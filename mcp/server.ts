import { randomUUID } from "node:crypto"

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

import type { Principal } from "../core/application/local/principal"
import type { SseHub } from "../core/application/local/sse-hub"
import type { Services } from "../core/compose"
import type { AnyRouteDef } from "../http/route"
import { V1_ROUTES } from "../http/routes"
import { MCP_RESOURCE_TEMPLATES, readMcpResource } from "./resources"
import { buildMcpToolRegistry, invokeMcpTool, type McpToolEntry } from "./tools"

export interface CreateMcpServerOptions {
  readonly getPrincipal: () => Promise<Principal>
  readonly services: Services
  readonly sseHub: SseHub
  readonly routes?: readonly AnyRouteDef[]
}

function registerToolHandlers(mcp: McpServer, tools: readonly McpToolEntry[], options: CreateMcpServerOptions): void {
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as { type: "object"; properties?: Record<string, object>; required?: string[] },
      annotations: { readOnlyHint: t.readOnly, "x-untrusted": [...t.untrustedFields] },
    })),
  }))

  mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const principal = await options.getPrincipal()
    const args: Readonly<Record<string, unknown>> = req.params.arguments ?? {}
    const result = await invokeMcpTool({
      tools,
      name: req.params.name,
      args,
      principal,
      services: options.services,
      sseHub: options.sseHub,
      requestId: `mcp_${randomUUID()}`,
    })
    return {
      content: [{ type: "text", text: JSON.stringify(result.data) }],
      structuredContent:
        result.data !== null && typeof result.data === "object"
          ? result.data
          : { value: result.data },
      _meta: { "x-untrusted": [...result.untrustedFields] },
    }
  })
}

export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const tools = buildMcpToolRegistry(options.routes ?? V1_ROUTES)
  const mcp = new McpServer(
    { name: "exhibit", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {} } },
  )

  registerToolHandlers(mcp, tools, options)

  mcp.server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [] }))
  mcp.server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: MCP_RESOURCE_TEMPLATES.map((tpl) => ({
      uriTemplate: tpl.uriTemplate,
      name: tpl.name,
      description: tpl.description,
      mimeType: tpl.mimeType,
    })),
  }))
  mcp.server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const principal = await options.getPrincipal()
    const content = await readMcpResource({ uri: req.params.uri, principal, services: options.services })
    return { contents: [content] }
  })

  return mcp
}
