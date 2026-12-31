import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { assignDocumentSplit } from "../../../eval/charts/split"
import replayCases from "../../../eval/public/t1.json"

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "eval-script-")) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function run(name: string, data?: unknown) {
  const out = join(dir, "summary.json")
  const input = join(dir, "input.json")
  if (data !== undefined) writeFileSync(input, JSON.stringify(data))
  const args = data === undefined ? [] : ["--input", input]
  execFileSync(process.execPath, ["--import", "tsx", `scripts/eval/${name}.ts`, ...args, "--out", out])
  return JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>
}

it("AC-72: local and hosted CI both run T1 with required statistics", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }
  expect(pkg.scripts.ci).toContain("npm run eval:t1")
  expect(pkg.scripts["eval:t1"]).toContain("scripts/eval/run.ts")
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8")
  expect(workflow).toContain("run: npm run eval:t1")
  expect(workflow).toContain('REQUIRE_EVAL_STATS: "1"')
})

it("AC-72: T1 replays the synthetic retrieval case and writes its scored report", () => {
  const summary = run("run")
  expect(summary).toMatchObject({ tier: "T1", hits: 1, queries: 1 })
  expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("wilson 1 1")
})

function replay(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/eval/run.ts", ...args], { encoding: "utf8" })
}

it("AC-72: T1 scores the wrong item on the gold page as a miss", () => {
  const [example] = replayCases
  const [rainfall] = example.catalog
  expect(rainfall).toMatchObject({ docSha256: example.gold.docSha256, page: example.gold.page })
  const input = join(dir, "input.json")
  const out = join(dir, "summary.json")
  writeFileSync(input, JSON.stringify([{ ...example, gold: {
    ...example.gold, regionOrdinal: rainfall.regionOrdinal, titleFingerprint: rainfall.title.toLowerCase(),
  } }]))
  const result = replay("--input", input, "--out", out)
  expect(result.status).toBe(1)
  expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
    hits: 0, queries: 1, results: [{ id: example.id, hit: false }],
  })
  expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("wilson 0 1")
})

it("AC-72: T1 rejects missing or unresolved gold before looking up the query recording", () => {
  const [example] = replayCases
  const input = join(dir, "input.json")
  const out = join(dir, "summary.json")
  for (const gold of [undefined, { ...example.gold, docSha256: "a".repeat(64) },
    { ...example.gold, page: 2 }, { ...example.gold, regionOrdinal: 9 }]) {
    writeFileSync(input, JSON.stringify([{ ...example, query: "unrecorded query", gold }]))
    const result = replay("--input", input, "--out", out)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(gold
      ? `Unresolved gold ref at ${gold.docSha256}/${String(gold.page)}/${String(gold.regionOrdinal)}` : '"gold"')
    expect(existsSync(out)).toBe(false)
    expect(existsSync(join(dir, "report.md"))).toBe(false)
  }
})

it("AC-72: T1 accepts explicit input and output paths and rejects unknown flags and positional arguments", () => {
  expect(run("run", [{ ...replayCases[0], id: "explicit-path" }])).toMatchObject({
    queries: 1, hits: 1, results: [{ id: "explicit-path" }],
  })
  for (const [arg, diagnostic] of [["--unknown", "Unknown option"], ["positional", "Unexpected argument"]]) {
    const result = replay(arg)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(diagnostic)
  }
})

it("AC-45: the offline strength CLI writes the fitted calibration", () => {
  const docs = Array.from({ length: 30 }, (_, i) => i.toString(16).padStart(64, "0"))
  const docSha256 = docs.find(doc => assignDocumentSplit(doc) === "calib")
  const rows = [0, 1].map(score => ({ docSha256, relevant: Boolean(score), features: {
    bm25InvRank: 0, bm25NormScore: 0, vectorCosine: 0, armsAgreeing: 0, rerankScore: score, matchedTitleOrCells: 0,
  } }))
  const { measuredRows } = JSON.parse(readFileSync("eval/calibration/strength.placeholder.json", "utf8")) as { measuredRows: Record<string, string> }
  expect(run("calibrate-strength", { rows, measuredRows })).toMatchObject({ placeholder: false, schemaVersion: "cs.calibration.strength/1" })
})

it("AC-141: the offline densities CLI writes its public page summary", () => {
  expect(run("densities", { source: "m7-public", documents: [{ docSha256: "b".repeat(64), documentClass: "report", pageItemCounts: [2, 2] }] }))
    .toMatchObject({ medianItemsPerPage: 2, p95ItemsPerPage: 2 })
})
