import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { expect, it, vi } from "vitest"
import { findHighestRouteTableFile } from "../../../core/adapters/rule-table-fs/load"
import { askHarness } from "./helpers"

it("AC-59@M7: with no answer.* row POST /v1/asks fails policy before any gateway call", async (ctx) => {
  const send = vi.fn().mockRejectedValue(new Error("Unexpected model request"))
  const h = await askHarness(ctx, {
    overrides: { gatewayTransport: { send } },
    setupConfig(dir) {
      const file = findHighestRouteTableFile(path.join(dir, "routes"))
      const table = JSON.parse(readFileSync(file, "utf8")) as { rules: { task: string }[] }
      table.rules = table.rules.filter((r) => !r.task.startsWith("answer."))
      writeFileSync(file, JSON.stringify(table))
    },
  })
  const response = await h.request("POST", "", {body:{ question: "Revenue?" }})
  expect(response.status).toBe(503)
  expect((await response.json() as {detail:string}).detail).toMatch(/policy/i)
  expect(send).not.toHaveBeenCalled()
})
