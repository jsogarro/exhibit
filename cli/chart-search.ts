import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { loadConfigOrExit } from "../core/config/load"
import { formatConfigPrint } from "../core/config/print"
import type { Id } from "../core/domain/ids"

export interface CliCommandDef {
  readonly name: string
  readonly description: string
  readonly run: (args: readonly string[]) => number | Promise<number>
}

export const CLI_COMMANDS: readonly CliCommandDef[] = [
  {
    name: "config print",
    description: "Print resolved configuration with secrets redacted and value sources.",
    run: () => {
      const loaded = loadConfigOrExit()
      process.stdout.write(formatConfigPrint(loaded))
      return 0
    },
  },
  {
    name: "start",
    description: "Start web and/or worker processes (--role web|worker|all).",
    run: async (args) => {
      const { runStartCli } = await import("./start")
      return runStartCli(args)
    },
  },
  {
    name: "mcp",
    description: "Run the read-only MCP server over stdio (--stdio).",
    run: async (args) => {
      const { runMcpCli } = await import("./mcp")
      return runMcpCli(args)
    },
  },
  {
    name: "rebuild",
    description: "Rebuild derived projections from canonical JSON (--projection).",
    run: async (args) => {
      if (!args.includes("--projection")) {
        console.error("Usage: chart-search rebuild --projection [--workspace <ws_id>]")
        return 1
      }
      const wsIdx = args.indexOf("--workspace")
      const workspaceId =
        wsIdx !== -1 && args[wsIdx + 1] ? (args[wsIdx + 1] as Id<"ws">) : undefined
      const loaded = loadConfigOrExit()
      const [{ openDataRoot }, { DataRootError }, { compose, createDataRootTools }] =
        await Promise.all([
          import("../core/application/dataroot/open"),
          import("../core/application/dataroot/verify"),
          import("../core/compose"),
        ])
      try {
        await openDataRoot(loaded.config.CS_DATA_ROOT, { ...createDataRootTools(), mode: "verify-only" })
      } catch (err) {
        if (!(err instanceof DataRootError)) throw err
        console.error(err.message)
        return 1
      }
      const container = compose(loaded.config, { role: "worker" })
      try {
        const result = await container.projection.rebuild({ workspaceId })
        process.stdout.write(`${JSON.stringify(result)}\n`)
        return 0
      } finally {
        await container.close()
      }
    },
  },
] as const

export async function runCli(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    const lines = [
      "Usage: chart-search <command>",
      "",
      "Commands:",
      ...CLI_COMMANDS.map((cmd) => `  ${cmd.name.padEnd(18)} ${cmd.description}`),
    ]
    process.stdout.write(`${lines.join("\n")}\n`)
    return 0
  }

  const twoWord = argv.slice(0, 2).join(" ")
  const matched =
    CLI_COMMANDS.find((cmd) => cmd.name === twoWord) ??
    CLI_COMMANDS.find((cmd) => cmd.name === argv[0])

  if (!matched) {
    console.error(`Unknown command: ${argv.join(" ")}`)
    return 1
  }

  const consumed = matched.name.split(" ").length
  return matched.run(argv.slice(consumed))
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code)
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err))
      process.exit(1)
    })
}
