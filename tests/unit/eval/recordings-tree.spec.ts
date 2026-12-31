import { expect, it } from "vitest"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { checkRecordingRows, loadRecordings } from "../../../eval/report/recordings"

it("AC-72: [r7#10c] every recording in the tree must match the rowVersion of its replayed row", () => {
  const table = loadRuleTableFromFs("config")
  const recordings = loadRecordings("eval/recordings")
  expect(recordings.length).toBeGreaterThan(0)
  expect(() => { checkRecordingRows(recordings, table) }).not.toThrow()
  const stale = { ...recordings[0], rowVersion: "0".repeat(64) }
  expect(() => { checkRecordingRows([...recordings.slice(1), stale], table) }).toThrow(/stale rowVersion/)
  const edited = table.rules.map(row => row.id === stale.ruleId ? row : { ...row, rowVersion: "other" })
  expect(() => { checkRecordingRows([recordings[0]], { ...table, rules: edited }) }).not.toThrow()
})
