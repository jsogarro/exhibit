import { execFileSync } from "node:child_process"

export function resolveEvalStatsScript(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.EVAL_STATS_SCRIPT?.trim() ?? ""
  return configured.length === 0 ? "eval/stats/cli.ts" : configured
}

function shellArgument(arg: string): string {
  return /^[a-zA-Z0-9_./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'"
}

export function runStats(args: readonly string[], script = resolveEvalStatsScript()) {
  const argv = ["--import", "tsx", script, ...args]
  const stdout = execFileSync(process.execPath, argv, { encoding: "utf8" })
  return { command: ["node", ...argv.map(shellArgument)].join(" "), stdout }
}

export function formatStatsReport(metric: string, args: readonly string[], script = resolveEvalStatsScript()): string {
  const { command, stdout } = runStats(args, script)
  return [`## ${metric}`, "", "```text", `$ ${command}`, stdout + "```", ""].join("\n")
}
