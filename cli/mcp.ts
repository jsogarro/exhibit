import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"

import { openDataRoot } from "../core/application/dataroot/open"
import { DataRootError } from "../core/application/dataroot/verify"
import { compose, createDataRootTools } from "../core/compose"
import { loadConfigOrExit } from "../core/config/load"
import { createMcpServer } from "../mcp/server"

export const MCP_NO_SPEND_CAP_NOTICE =
  "no spend cap is set — configure caps with PUT /v1/usage/limits to bound total spend."

export function formatMcpHelp(): string {
  return [
    "Usage: chart-search mcp --stdio",
    "",
    "Run the read-only exhibit MCP server over stdio (no token required; acts as the local user).",
    "Streamable HTTP is served at /mcp by `chart-search start` using the local Bearer token.",
    "",
    "Residual risk (prompt injection & agent limits):",
    "  An external agent can be steered by untrusted document text it reads through MCP.",
    "  1. Spend: per-ask caps bound one ask, not how many asks an agent issues; by default",
    `     ${MCP_NO_SPEND_CAP_NOTICE} Use GET /v1/usage to inspect spend by source.`,
    "  2. Exfiltration: the local token grants read access to the whole corpus; an agent",
    "     that also holds an outbound tool (web fetch, email, shell) can be steered to",
    "     exfiltrate corpus content. Do not grant outbound tools to an agent reading",
    "     untrusted documents.",
    "",
  ].join("\n")
}

export async function runMcpCli(args: readonly string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(formatMcpHelp())
    return 0
  }
  if (!args.includes("--stdio")) {
    process.stderr.write("Usage: chart-search mcp --stdio\n")
    return 1
  }

  const loaded = loadConfigOrExit()
  try {
    await openDataRoot(loaded.config.CS_DATA_ROOT, {
      ...createDataRootTools(),
      mode: "verify-only",
    })
  } catch (err) {
    if (!(err instanceof DataRootError)) throw err
    process.stderr.write(`${err.message}\n`)
    return 1
  }

  const container = compose(loaded.config, { role: "web" })
  if (!container.services.usage?.hasAnyLimits()) {
    process.stderr.write(`Warning: ${MCP_NO_SPEND_CAP_NOTICE}\n`)
  }

  const server = createMcpServer({
    getPrincipal: () => container.localPrincipal.getLocalPrincipal(),
    services: container.services,
    sseHub: container.sseHub,
  })
  const transport = new StdioServerTransport()
  await server.connect(transport)

  await new Promise<void>((resolve) => {
    let closed = false
    const done = (): void => {
      if (closed) return
      closed = true
      resolve()
    }
    process.stdin.once("end", done)
    process.once("SIGTERM", done)
    process.once("SIGINT", done)
  })

  await server.close().catch(() => {
    // Ignore close errors during stdio shutdown
  })
  await container.close()
  return 0
}
