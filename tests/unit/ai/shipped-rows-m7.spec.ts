import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createFixtureConfigDir } from "../../helpers/fixture-config"

it("AC-59@M7: answer.* rows without a passing gate record are rejected at load", (ctx) => {
  const fixture = createFixtureConfigDir({ fixtureDirs: [path.resolve("tests/fixtures/routes-answer")] })
  ctx.onTestFinished(fixture.cleanup)
  const loaded = loadRuleTableFromFs(fixture.configDir)
  for (const task of ["answer.plan", "answer.write"] as const) {
    const row = loaded.rules.find((candidate) => candidate.task === task)
    if (!row?.gate) throw new Error(`Missing fixture gate for ${task}`)
    expect(row.gate.result).toBe("pass")
    const file = path.join(fixture.runsDir, `${row.gate.run}.json`)
    const original = readFileSync(file, "utf8")
    writeFileSync(file, JSON.stringify({ ...JSON.parse(original), result: "fail" }))
    expect(() => loadRuleTableFromFs(fixture.configDir)).toThrow(/did not pass/)
    writeFileSync(file, original)
  }
})
