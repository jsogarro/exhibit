import { readFileSync, writeFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { loadRuleTableFromFs } from "../../core/adapters/rule-table-fs/load"
import type { ValidatedRuleTable } from "../../core/domain/ai/rule-table"

export function runProducer(produce: (input: unknown, table: ValidatedRuleTable) => unknown) {
  const { values } = parseArgs({ options: { input: { type: "string" }, out: { type: "string" } } })
  if (!values.input || !values.out) throw new Error("Expected --input <measurements.json> --out <summary.json>")
  const input: unknown = JSON.parse(readFileSync(values.input, "utf8"))
  const summary = produce(input, loadRuleTableFromFs("config"))
  writeFileSync(values.out, JSON.stringify(summary, null, 2) + "\n")
}
