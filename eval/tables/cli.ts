import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { createPaidCallers, createPoppler, loadRouteLookup, NO_CALLS } from "../cli-runtime"
import { loadTablePacket } from "../packet"
import { parseRunFlags } from "../run-support"
import { createCliDoclingRunner } from "./docling"
import { runP2b } from "./run"

// tsx eval/tables/cli.ts --gold <packet> --pdfs <dir> --max-usd <n> --budget <name> --out <dir> [--dry-run]
export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const flags = parseRunFlags(argv)
  const packet = await loadTablePacket({ goldDir: flags.gold, pdfsDir: flags.pdfs, pdf: createPoppler() })
  const dataRoot = env.CS_DATA_ROOT ?? "./data"
  const callers = flags.dryRun ? NO_CALLS : await createPaidCallers(env, dataRoot)
  try {
    const res = await runP2b({
      gold: packet.gold, inputs: packet.inputs, caller: callers.table, docling: createCliDoclingRunner(), route: loadRouteLookup(env),
      maxUsd: flags.maxUsd, budget: flags.budget, dryRun: flags.dryRun, date: flags.date,
      dataRoot, out: flags.out, summaryDir: path.resolve(import.meta.dirname, "../runs"),
    })
    if (!flags.dryRun) console.log(`wrote ${res.summaryPath}`)
  } finally {
    await callers.close()
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  await main(process.argv.slice(2))
}
