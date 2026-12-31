import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { formatStatsReport } from "../../../eval/report/write"
import { requireEvalStats } from "../../helpers/require-eval-stats"

it("AC-72: reports contain the executable statistics command and verbatim stdout", () => {
  const script = requireEvalStats(undefined, { env: { REQUIRE_EVAL_STATS: "1" } })
  if (!script) throw new Error("Bundled stats CLI missing")
  const args = ["wilson", "3", "8"]
  const stdout = execFileSync(process.execPath, ["--import", "tsx", script, ...args], { encoding: "utf8" })
  expect(formatStatsReport("hit@1", args, script)).toContain(
    ["$ node --import tsx " + script + " wilson 3 8", stdout].join("\n"),
  )
})
