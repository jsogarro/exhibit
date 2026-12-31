import { existsSync } from "node:fs"
import { resolveEvalStatsScript } from "../../eval/report/write"

export { resolveEvalStatsScript }

export function requireEvalStats(
  ctx?: { readonly skip: (note?: string) => void },
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly fileExists?: (filePath: string) => boolean
  } = {},
): string | null {
  const env = options.env ?? process.env
  const script = resolveEvalStatsScript(env)
  if ((options.fileExists ?? existsSync)(script)) return script
  const message = `Statistics CLI missing: ${script}`
  if (env.REQUIRE_EVAL_STATS === "1") throw new Error(message)
  console.warn(`SKIPPED: ${message}`)
  ctx?.skip(message)
  return null
}
