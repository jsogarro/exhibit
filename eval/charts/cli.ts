import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { createPaidCallers, createPoppler, loadRouteLookup, NO_CALLS, type PaidCallers } from "../cli-runtime"
import { loadChartPacket } from "../packet"
import { assertReplayCovers, createReplayCaller, readReplayRunId } from "../replay"
import { parseLimit, parseReplayFlag, parseRunFlags } from "../run-support"
import { planChartCalls, runP2 } from "./run"

function liveCallers(dryRun: boolean, env: Readonly<Record<string, string | undefined>>, dataRoot: string): Promise<PaidCallers> {
  return dryRun ? Promise.resolve(NO_CALLS) : createPaidCallers(env, dataRoot)
}

// tsx eval/charts/cli.ts --gold <packet> --pdfs <dir> --max-usd <n> --budget <name> --out <dir> [--limit <n>] [--dry-run] [--replay <p2-calls.jsonl>]
export async function main(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const flags = parseRunFlags(argv)
  const packet = await loadChartPacket({ goldDir: flags.gold, pdfsDir: flags.pdfs, pdf: createPoppler() })
  const dataRoot = env.CS_DATA_ROOT ?? "./data"
  const replayFile = parseReplayFlag(argv)
  const route = loadRouteLookup(env)
  const limit = parseLimit(argv)
  // A replay answers from the log at cost 0, so it needs no keys or gateway and writes its summary beside the record.
  const replay = replayFile ? createReplayCaller(replayFile) : undefined
  if (replay && !flags.dryRun) {
    assertReplayCovers(replay, planChartCalls(packet.gold, route, { limit }))
  }
  const callers = replay ? { ...NO_CALLS, chart: replay } : await liveCallers(flags.dryRun, env, dataRoot)
  try {
    const res = await runP2({
      gold: packet.gold, caller: callers.chart, route, inputFor: packet.inputFor,
      limit, maxUsd: flags.maxUsd, budget: flags.budget, dryRun: flags.dryRun, date: flags.date,
      dataRoot, out: flags.out, summaryDir: replayFile ? flags.out : path.resolve(import.meta.dirname, "../runs"),
      replayOf: replayFile ? readReplayRunId(replayFile) : undefined,
    })
    if (res.summary) console.log(`wrote ${res.summaryPath}`)
  } finally {
    await callers.close()
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  await main(process.argv.slice(2))
}
