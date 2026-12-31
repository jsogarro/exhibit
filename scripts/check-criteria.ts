import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export interface MilestoneRequirement { readonly milestones: readonly string[]; readonly merges: readonly string[]; readonly records: readonly string[]; readonly tests?: readonly { readonly file: string; readonly title: string }[] }
export interface MilestoneEntry { readonly id: string; readonly requires: MilestoneRequirement; readonly closedAt: string | null; readonly commit: string | null; readonly mergeShas: readonly string[] }
export interface CriterionEntry { readonly tag: "v1" | "v1.x" | "SaaS" | "withdrawn"; readonly milestone: string | null; readonly stages?: readonly string[]; readonly attest?: boolean; readonly attestOnly?: boolean; readonly attestParts?: readonly string[] }
export interface R7Row { readonly r7: number; readonly ac: string; readonly part: string | null; readonly milestone: string; readonly file: string }
export interface CriteriaConfig { readonly milestones: readonly MilestoneEntry[]; readonly criteria: Readonly<Record<string, CriterionEntry>>; readonly r7: readonly R7Row[] }
export interface ListedTest { readonly file: string; readonly leafTitle: string; readonly fullName: string; readonly project: string; readonly source: "vitest" | "playwright" | "playwright-ui" }
export interface RunTestResult extends ListedTest { readonly status: "passed" | "failed" | "skipped" | "pending" | "todo" }
export interface CriteriaCheckOptions { readonly config: CriteriaConfig; readonly listed: readonly ListedTest[]; readonly results: readonly RunTestResult[]; readonly mergeSubjects: readonly string[]; readonly hasSourceHistory: boolean; readonly attestDir?: string; readonly recordsDir?: string; readonly requiredReports?: readonly string[]; readonly presentReports?: Readonly<Record<string, number>>; readonly minReportTimeMs?: number; readonly strictFinal?: boolean }
export interface CriteriaCheckResult { readonly ok: boolean; readonly errors: readonly string[]; readonly skips: readonly string[] }

export const CRITERION_TITLE_RE = /^(AC-(\d+)(@M\d+|@MU)?|UI-(\d+)): /

export function extractLeafTitle(fullName: string): string { return fullName.split(" > ").at(-1) ?? fullName }
export function extractCriterionId(leafTitle: string): string | null { return CRITERION_TITLE_RE.exec(leafTitle)?.[1] ?? null }
function normalizeRelFile(filePath: string): string {
  const posix = filePath.split(path.sep).join("/")
  const idx = posix.indexOf("tests/")
  return idx >= 0 ? posix.slice(idx) : posix
}
function recordExists(dir: string, id: string): boolean {
  if (!dir || !existsSync(dir)) return false
  return existsSync(path.join(dir, `${id}.json`)) || existsSync(path.join(dir, `${id}.md`)) || existsSync(path.join(dir, id))
}
function checkCriterionAttestParts(entry: CriterionEntry, closed: Set<string>, attestDir: string): string[] {
  const errs: string[] = []
  for (const part of entry.attestParts ?? []) {
    const ms = /@(M\d+|MU)$/.exec(part)?.[1] ?? entry.milestone
    if (ms && closed.has(ms) && !recordExists(attestDir, part)) errs.push(`Missing attestation record "${part}" in ${attestDir}`)
  }
  return errs
}
export function checkAttestDir(config: CriteriaConfig, attestDir: string): { readonly ok: boolean; readonly errors: readonly string[] } {
  const closed = new Set(config.milestones.filter((m) => m.closedAt !== null).map((m) => m.id))
  const errors = Object.values(config.criteria).flatMap((entry) => checkCriterionAttestParts(entry, closed, attestDir))
  for (const ms of config.milestones.filter((m) => m.closedAt !== null)) {
    for (const rec of ms.requires.records.filter((r) => r.startsWith("attest:"))) {
      if (!recordExists(attestDir, rec.slice(7))) errors.push(`Milestone ${ms.id} missing required attest record "${rec.slice(7)}"`)
    }
  }
  return { ok: errors.length === 0, errors }
}
function checkReports(options: CriteriaCheckOptions, errors: string[]): void {
  if (!options.requiredReports || !options.presentReports) return
  for (const name of options.requiredReports) {
    const ts = options.presentReports[name] as number | undefined
    if (ts === undefined) errors.push(`Missing required test run report: ${name}`)
    else if (options.minReportTimeMs !== undefined && ts < options.minReportTimeMs) errors.push(`Stale test run report: ${name}`)
  }
}
function validateListedItem(config: CriteriaConfig, item: ListedTest): { readonly id?: string; readonly error?: string } {
  const id = extractCriterionId(item.leafTitle)
  if (!id) return {}
  const atIdx = id.indexOf("@")
  const baseId = atIdx === -1 ? id : id.slice(0, atIdx)
  const stage = atIdx === -1 ? null : id.slice(atIdx + 1)
  const spec = config.criteria[baseId] as CriterionEntry | undefined
  if (!spec) return { error: `Unknown criterion id "${id}" in ${item.file}` }
  if (spec.tag === "withdrawn") return { error: `Withdrawn criterion id "${id}" in ${item.file}` }
  if (stage !== null && !spec.stages?.includes(stage)) return { error: `Criterion "${baseId}" has no stage "@${stage}"` }
  return { id }
}
function indexListedById(config: CriteriaConfig, listed: readonly ListedTest[], errors: string[]): Map<string, ListedTest[]> {
  const byId = new Map<string, ListedTest[]>()
  for (const item of listed) {
    const res = validateListedItem(config, item)
    if (res.error) errors.push(res.error)
    else if (res.id) { const list = byId.get(res.id) ?? []; list.push(item); byId.set(res.id, list) }
  }
  return byId
}
function computeSatisfiedIds(byId: Map<string, ListedTest[]>, results: readonly RunTestResult[]): Set<string> {
  const resultMap = new Map(results.map((r) => [`${normalizeRelFile(r.file)}::${r.leafTitle}::${r.project}`, r]))
  const satisfied = new Set<string>()
  for (const [id, tests] of byId.entries()) {
    const uiTests = tests.filter((t) => t.source === "playwright-ui")
    if (uiTests.length > 0) {
      const allUiPass = uiTests.every((t) => resultMap.get(`${normalizeRelFile(t.file)}::${t.leafTitle}::${t.project}`)?.status === "passed")
      if (allUiPass) satisfied.add(id)
    } else {
      const anyPass = tests.some((t) => resultMap.get(`${normalizeRelFile(t.file)}::${t.leafTitle}::${t.project}`)?.status === "passed")
      if (anyPass) satisfied.add(id)
    }
  }
  return satisfied
}
function checkOneRecord(msId: string, rec: string, options: CriteriaCheckOptions): { readonly error?: string; readonly skip?: string } {
  const isAttest = rec.startsWith("attest:")
  const dir = isAttest ? options.attestDir : options.recordsDir
  const id = rec.slice(isAttest ? 7 : 11)
  if (!dir) return { skip: `skipped: source-only (${rec})` }
  return recordExists(dir, id) ? {} : { error: `Milestone ${msId} missing required ${isAttest ? "attest" : "prototype"} record "${id}"` }
}
function checkMilestoneMerges(ms: MilestoneEntry, options: CriteriaCheckOptions, ctx: { readonly errors: string[]; readonly skips: string[] }): void {
  if (!options.hasSourceHistory) { if (ms.requires.merges.length > 0) ctx.skips.push(`skipped: source-only (merge-ancestry:${ms.id})`); return }
  for (const br of ms.requires.merges) {
    if (!options.mergeSubjects.some((s) => s.includes(br))) ctx.errors.push(`Milestone ${ms.id} missing merge ancestry for "${br}"`)
  }
}
function checkMilestoneRecords(ms: MilestoneEntry, options: CriteriaCheckOptions, ctx: { readonly errors: string[]; readonly skips: string[] }): void {
  for (const rec of ms.requires.records) {
    const r = checkOneRecord(ms.id, rec, options)
    if (r.skip) ctx.skips.push(r.skip)
    if (r.error) ctx.errors.push(r.error)
  }
}
function checkClosedMilestone(ms: MilestoneEntry, options: CriteriaCheckOptions, ctx: { readonly closed: Set<string>; readonly errors: string[]; readonly skips: string[] }): void {
  for (const dep of ms.requires.milestones) {
    if (!ctx.closed.has(dep)) ctx.errors.push(`Milestone ${ms.id} is closed while dependency ${dep} is still open`)
  }
  checkMilestoneMerges(ms, options, ctx)
  checkMilestoneRecords(ms, options, ctx)
  for (const reqTest of ms.requires.tests ?? []) {
    const ok = options.results.some((r) => normalizeRelFile(r.file) === normalizeRelFile(reqTest.file) && r.leafTitle === reqTest.title && r.status === "passed")
    if (!ok) ctx.errors.push(`Milestone ${ms.id} missing passing required test ${reqTest.file} :: "${reqTest.title}"`)
  }
}
function checkSingleCriterion(id: string, spec: CriterionEntry, ctx: { readonly closed: Set<string>; readonly satisfied: Set<string>; readonly errors: string[] }): void {
  if (spec.tag === "withdrawn" || spec.attestOnly) return
  if (spec.milestone && ctx.closed.has(spec.milestone) && !ctx.satisfied.has(id)) ctx.errors.push(`Missing passing test for closed-milestone criterion ${id} (${spec.milestone})`)
  for (const stage of spec.stages ?? []) {
    const stagedId = `${id}@${stage}`
    if (ctx.closed.has(stage) && !ctx.satisfied.has(stagedId)) ctx.errors.push(`Missing passing test for staged criterion ${stagedId}`)
  }
}
function checkRequiredCriteriaAndR7(config: CriteriaConfig, closed: Set<string>, ctx: { readonly satisfied: Set<string>; readonly results: readonly RunTestResult[]; readonly errors: string[] }): void {
  for (const [id, spec] of Object.entries(config.criteria)) checkSingleCriterion(id, spec, { closed, satisfied: ctx.satisfied, errors: ctx.errors })
  for (const row of config.r7.filter((r) => closed.has(r.milestone))) {
    const tag = `[r7#${String(row.r7)}${row.part ?? ""}]`
    const prefix = `${row.ac}: ${tag}`
    const ok = ctx.results.some((r) => normalizeRelFile(r.file) === normalizeRelFile(row.file) && r.leafTitle.startsWith(prefix) && r.status === "passed")
    if (!ok) ctx.errors.push(`Missing passing §18.1 obligation ${tag} under ${row.ac} in ${row.file} (${row.milestone})`)
  }
}
export function checkCriteria(options: CriteriaCheckOptions): CriteriaCheckResult {
  const errors: string[] = []
  const skips: string[] = []
  checkReports(options, errors)
  const byId = indexListedById(options.config, options.listed, errors)
  const satisfied = computeSatisfiedIds(byId, options.results)
  const closed = new Set(options.config.milestones.filter((m) => m.closedAt !== null).map((m) => m.id))
  for (const ms of options.config.milestones.filter((m) => m.closedAt !== null)) checkClosedMilestone(ms, options, { closed, errors, skips })
  checkRequiredCriteriaAndR7(options.config, closed, { satisfied, results: options.results, errors })
  if (options.attestDir) errors.push(...checkAttestDir(options.config, options.attestDir).errors)
  if (options.strictFinal && skips.length > 0) errors.push(`Strict final check refuses source-only skips: ${skips.join(", ")}`)
  return { ok: errors.length === 0, errors, skips }
}
export function reconcileMilestones(params: { readonly config: CriteriaConfig; readonly listed: readonly ListedTest[]; readonly results: readonly RunTestResult[]; readonly mergeSubjects: readonly string[]; readonly headCommit: string; readonly attestDir: string; readonly recordsDir: string; readonly nowIso?: string }): { readonly config: CriteriaConfig; readonly flipped: readonly string[] } {
  if (!params.attestDir || !existsSync(params.attestDir)) throw new Error("milestones:reconcile requires an existing --attest <dir>")
  if (!params.recordsDir || !existsSync(params.recordsDir)) throw new Error("milestones:reconcile requires an existing --records <dir>")
  const nowIso = params.nowIso ?? new Date().toISOString()
  let current: CriteriaConfig = { ...params.config, milestones: params.config.milestones.map((m) => ({ ...m })) }
  const flipped: string[] = []
  for (let i = 0; i < current.milestones.length; i += 1) {
    const m = current.milestones[i]
    if (m.closedAt !== null) continue
    const candidate: CriteriaConfig = { ...current, milestones: current.milestones.map((e, idx) => (idx === i ? { ...e, closedAt: nowIso, commit: params.headCommit, mergeShas: [...e.requires.merges] } : e)) }
    const res = checkCriteria({ config: candidate, listed: params.listed, results: params.results, mergeSubjects: params.mergeSubjects, hasSourceHistory: true, attestDir: params.attestDir, recordsDir: params.recordsDir, strictFinal: true })
    if (res.ok) { current = candidate; flipped.push(m.id) }
  }
  return { config: current, flipped }
}
interface PlaywrightSuite { readonly file?: string; readonly specs?: readonly { readonly title: string; readonly file?: string; readonly tests?: readonly { readonly projectName?: string; readonly status?: string; readonly results?: readonly { readonly status?: string }[] }[] }[]; readonly suites?: readonly PlaywrightSuite[] }
function mapStatus(raw: string | undefined): RunTestResult["status"] {
  if (raw === "passed" || raw === "expected") return "passed"
  if (raw === "skipped" || raw === "pending" || raw === "todo") return raw
  return "failed"
}
function collectPlaywrightEntries(ctx: { readonly suites?: readonly PlaywrightSuite[]; readonly source: "playwright" | "playwright-ui"; readonly listed: ListedTest[]; readonly results: RunTestResult[]; readonly parentFile?: string }): void {
  for (const suite of ctx.suites ?? []) {
    const file = suite.file ?? ctx.parentFile ?? ""
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const entry: ListedTest = { file: spec.file ?? file, leafTitle: spec.title, fullName: spec.title, project: t.projectName ?? (ctx.source === "playwright-ui" ? "desktop-light" : "browser"), source: ctx.source }
        ctx.listed.push(entry); ctx.results.push({ ...entry, status: mapStatus(t.results?.[t.results.length - 1]?.status ?? t.status) })
      }
    }
    collectPlaywrightEntries({ ...ctx, suites: suite.suites, parentFile: file })
  }
}
function loadVitestReports(rootDir: string, projects: readonly string[]): { readonly listed: ListedTest[]; readonly results: RunTestResult[]; readonly present: Record<string, number> } {
  const listed: ListedTest[] = []; const results: RunTestResult[] = []; const present: Record<string, number> = {}
  for (const project of projects) {
    const reportName = `vitest-${project}.json`
    const reportPath = path.join(rootDir, "reports", reportName)
    if (!existsSync(reportPath)) continue
    present[reportName] = statSync(reportPath).mtimeMs
    const rep = JSON.parse(readFileSync(reportPath, "utf8")) as { readonly testResults?: readonly { readonly name: string; readonly assertionResults?: readonly { readonly fullName?: string; readonly title: string; readonly status: string }[] }[] }
    for (const fr of rep.testResults ?? []) {
      for (const a of fr.assertionResults ?? []) {
        const entry: ListedTest = { file: fr.name, leafTitle: a.title, fullName: a.fullName ?? a.title, project, source: "vitest" }
        listed.push(entry); results.push({ ...entry, status: mapStatus(a.status) })
      }
    }
  }
  return { listed, results, present }
}
export function loadWorkspaceEvidence(rootDir: string, sourceRepo?: string): { readonly listed: ListedTest[]; readonly results: RunTestResult[]; readonly mergeSubjects: string[]; readonly hasSourceHistory: boolean; readonly requiredReports: string[]; readonly presentReports: Record<string, number> } {
  const cfgPath = path.join(rootDir, "vitest.config.ts")
  const projects = existsSync(cfgPath) ? Array.from(readFileSync(cfgPath, "utf8").matchAll(/name:\s*["']([^"']+)["']/g), (m) => m[1]) : ["unit"]
  const requiredReports = projects.map((p) => `vitest-${p}.json`)
  const vitest = loadVitestReports(rootDir, projects)
  const listed = [...vitest.listed]; const results = [...vitest.results]; const presentReports = { ...vitest.present }
  for (const [cfgFile, reportName, source] of [["playwright.config.ts", "playwright.json", "playwright"], ["playwright.ui.config.ts", "playwright-ui.json", "playwright-ui"]] as const) {
    if (!existsSync(path.join(rootDir, cfgFile))) continue
    requiredReports.push(reportName)
    const reportPath = path.join(rootDir, "reports", reportName)
    if (!existsSync(reportPath)) continue
    presentReports[reportName] = statSync(reportPath).mtimeMs
    const rep = JSON.parse(readFileSync(reportPath, "utf8")) as { readonly suites?: readonly PlaywrightSuite[] }
    collectPlaywrightEntries({ suites: rep.suites, source, listed, results })
  }
  let hasSourceHistory = false; let mergeSubjects: string[] = []
  try {
    const gitRoot = sourceRepo ?? rootDir
    execFileSync("git", ["cat-file", "-e", "d816987^{commit}"], { cwd: gitRoot, stdio: "ignore" })
    hasSourceHistory = true
    mergeSubjects = execFileSync("git", ["log", "--merges", "--format=%s"], { cwd: gitRoot, encoding: "utf8" }).split(/\r?\n/).filter(Boolean)
  } catch { /* export has no baseline */ }
  return { listed, results, mergeSubjects, hasSourceHistory, requiredReports, presentReports }
}
function argValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : undefined
}
const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const argv = process.argv.slice(2); const rootDir = process.cwd(); const cfgPath = path.join(rootDir, "criteria.milestones.json")
  const config = JSON.parse(readFileSync(cfgPath, "utf8")) as CriteriaConfig
  const attestDir = argValue(argv, "--attest"); const recordsDir = argValue(argv, "--records")
  const evidence = loadWorkspaceEvidence(rootDir, argValue(argv, "--source-repo"))
  if (argv.includes("--reconcile")) {
    if (!attestDir || !recordsDir) { console.error("milestones:reconcile requires --attest and --records"); process.exit(1) }
    const headCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim()
    const rec = reconcileMilestones({ config, ...evidence, headCommit, attestDir, recordsDir })
    if (rec.flipped.length > 0) writeFileSync(cfgPath, `${JSON.stringify(rec.config, null, 2)}\n`, "utf8")
    console.log(rec.flipped.length > 0 ? `Flipped milestones: ${rec.flipped.join(", ")}` : "No milestones flipped."); process.exit(0)
  }
  const res = checkCriteria({ config, ...evidence, attestDir, recordsDir, strictFinal: argv.includes("--final") })
  for (const skip of res.skips) console.log(skip)
  if (!res.ok) { for (const err of res.errors) console.error(err); process.exit(1) }
  console.log("check:criteria OK")
}
