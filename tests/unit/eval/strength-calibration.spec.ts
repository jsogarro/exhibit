import { expect, it } from "vitest"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { classifyStrength, validateStrengthCalibration } from "../../../core/domain/search/strength"
import { assignDocumentSplit } from "../../../eval/charts/split"
import { fitStrength } from "../../../scripts/eval/calibrate-strength"

const table = loadRuleTableFromFs("config")
const features = { bm25InvRank: 0, bm25NormScore: 0, vectorCosine: 0, armsAgreeing: 0, rerankScore: 0, matchedTitleOrCells: 0 }

it("AC-45: strength uses only calibration documents and records measured row versions", () => {
  const docs = Array.from({ length: 30 }, (_, i) => i.toString(16).padStart(64, "0"))
  const docSha256 = docs.find(doc => assignDocumentSplit(doc) === "calib")
  if (!docSha256) throw new Error("Missing calibration fixture")
  const positive = { docSha256, features: { ...features, rerankScore: 1 }, relevant: true }
  const negative = { ...positive, features, relevant: false }
  const rows = [positive, negative]
  const measuredRows = Object.fromEntries(table.rules.filter(row => row.task.startsWith("embed.") || row.task === "rerank")
    .map(row => [row.id, row.rowVersion]))
  const fit = fitStrength({ rows, measuredRows }, table)
  expect(() => fitStrength({ rows, measuredRows: { ...measuredRows, "rerank-v1": "0".repeat(64) } }, table)).toThrow(/rowVersion/)
  expect(validateStrengthCalibration(fit, table).ok).toBe(true)
  expect(fit.placeholder).toBe(false)
  expect(fit.weights.rerankScore).toBeGreaterThan(0)
  const hit = { bm25Rank: null, bm25NormScore: 0, rerankScore: 1, vectorCosine: null, armsAgreeing: false, matchedTitleOrCells: false, orFallbackOnly: false }
  expect(classifyStrength(hit, fit)).toBe("strong")
  expect(classifyStrength({ ...hit, rerankScore: 0 }, fit)).toBe("weak")
  const holdout = docs.find(doc => assignDocumentSplit(doc) === "test")
  if (!holdout) throw new Error("Missing test fixture")
  expect(() => fitStrength({ rows: [...rows, { ...negative, docSha256: holdout }], measuredRows }, table)).toThrow(/calib/)
})
