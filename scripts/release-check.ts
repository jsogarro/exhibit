import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { checkAttestDir, type CriteriaConfig } from "./check-criteria"
import { checkSecrets } from "./check-secrets"

export interface PdfManifestRow { readonly path: string; readonly sha256: string; readonly origin: string; readonly rightsBasis: string }
export interface SampleManifestRow { readonly path: string; readonly title: string; readonly publisher: string; readonly url: string; readonly retrievedAt: string; readonly licence: string; readonly sha256: string }
export interface ReleaseCheckOptions { readonly exportDir: string; readonly sourceRepo?: string; readonly attestDir?: string; readonly initialExport?: boolean; readonly smoke?: boolean; readonly finalRelease?: boolean; readonly publicCi?: boolean; readonly env?: Readonly<Record<string, string | undefined>> }
export interface ReleaseCheckResult { readonly ok: boolean; readonly errors: readonly string[]; readonly warnings: readonly string[]; readonly skips: readonly string[] }
interface CleanRoomCtx { readonly allowedAuthors: Set<string>; readonly excludedNameRegex: RegExp | null; readonly validatedCommits: string[] }

const EXERCISE_FILES = new Set(["BRIEF.md", "SUBMISSION.md", "scripts/package-submission.sh"])
const FINAL_MILESTONES = ["M0", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "MU", "M11"] as const
const BINARY_EXTS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".woff", ".woff2", ".ttf", ".otf", ".webm", ".mp4", ".wav", ".mp3", ".zip", ".gz", ".zst", ".db"])
const excludedLinesCache = new Map<string, Set<string>>()

function sha256File(filePath: string): string { return createHash("sha256").update(readFileSync(filePath)).digest("hex") }
function gitText(args: readonly string[], cwd: string): string { return execFileSync("git", args, { cwd, encoding: "utf8" }).trim() }
const GLOBSTAR_SLASH = "\uE000"
const GLOBSTAR = "\uE001"
function globToRegExp(p: string): RegExp {
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, GLOBSTAR_SLASH).replace(/\*\*/g, GLOBSTAR).replace(/\*/g, "[^/]*").replaceAll(GLOBSTAR_SLASH, "(?:.+/)?").replaceAll(GLOBSTAR, ".*")
  return new RegExp(`^${escaped}$`)
}
export function loadAllowlist(rootDir: string): readonly RegExp[] {
  const allowPath = path.join(rootDir, "release/allowlist.txt")
  return existsSync(allowPath) ? readFileSync(allowPath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("#")).map(globToRegExp) : []
}
function walkTree(rootDir: string, relDir = ""): { readonly files: string[]; readonly nestedGitDirs: string[] } {
  const files: string[] = []; const nestedGitDirs: string[] = []; const fullDir = path.join(rootDir, relDir)
  if (!existsSync(fullDir)) return { files, nestedGitDirs }
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (entry.name === ".git" && relDir !== "") nestedGitDirs.push(rel)
    else if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".next") continue
    else if (entry.isDirectory()) { const sub = walkTree(rootDir, rel); files.push(...sub.files); nestedGitDirs.push(...sub.nestedGitDirs) }
    else if (entry.isFile()) files.push(rel)
  }
  return { files: files.toSorted(), nestedGitDirs }
}
export function validatePdfManifest(rootDir: string): { readonly ok: boolean; readonly pdfCount: number; readonly errors: readonly string[] } {
  const errors: string[] = []; const manifestPath = path.join(rootDir, "release/pdf-manifest.json")
  if (!existsSync(manifestPath)) return { ok: false, pdfCount: 0, errors: ["Missing release/pdf-manifest.json"] }
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { readonly files?: readonly PdfManifestRow[] }
  const byPath = new Map<string, PdfManifestRow>()
  for (const row of parsed.files ?? []) {
    if (!row.path || !/^[0-9a-f]{64}$/.test(row.sha256) || !row.origin.trim() || !row.rightsBasis.trim()) errors.push(`Invalid pdf-manifest row: ${row.path}`)
    byPath.set(row.path, row)
  }
  const pdfs = walkTree(rootDir).files.filter((f) => f.toLowerCase().endsWith(".pdf"))
  for (const pdf of pdfs) {
    const row = byPath.get(pdf)
    if (!row) errors.push(`Unmanifested PDF: ${pdf}`)
    else if (sha256File(path.join(rootDir, pdf)) !== row.sha256) errors.push(`PDF sha256 mismatch for ${pdf}`)
  }
  return { ok: errors.length === 0, pdfCount: pdfs.length, errors }
}
function validateSampleRow(row: SampleManifestRow): string[] {
  const errs: string[] = []; const label = row.path || "(unnamed)"
  if (!row.licence.trim()) errs.push(`Sample row ${label} missing licence`)
  if (!/^https?:\/\//.test(row.url)) errs.push(`Sample row ${label} missing valid URL`)
  if (!/^\d{4}-\d{2}-\d{2}/.test(row.retrievedAt)) errs.push(`Sample row ${label} missing valid retrievedAt`)
  if (!/^[0-9a-f]{64}$/.test(row.sha256)) errs.push(`Sample row ${label} missing valid sha256`)
  return errs
}
export function validateSampleManifest(rootDir: string, overrideData?: { readonly version?: number; readonly files?: readonly SampleManifestRow[] }): { readonly ok: boolean; readonly errors: readonly string[] } {
  let data = overrideData
  if (!data) {
    const p = path.join(rootDir, "sample-corpus/manifest.json")
    if (!existsSync(p)) return { ok: false, errors: ["Missing sample-corpus/manifest.json"] }
    data = JSON.parse(readFileSync(p, "utf8")) as { readonly version?: number; readonly files?: readonly SampleManifestRow[] }
  }
  if (!Array.isArray(data.files)) return { ok: false, errors: ["sample-corpus/manifest.json must contain a files array"] }
  const errors = (data.files as readonly SampleManifestRow[]).flatMap(validateSampleRow)
  return { ok: errors.length === 0, errors }
}
export function normalizeCleanRoomLine(line: string): string { return line.replace(/\s+/g, " ").trim() }
function addBlameLines(blameOut: string, commitSet: Set<string>, out: Set<string>): void {
  let currentSha = ""
  for (const rawLine of blameOut.split(/\r?\n/)) {
    const hdr = /^([0-9a-f]{40}) \d+ \d+/.exec(rawLine)
    if (hdr) { currentSha = hdr[1].toLowerCase(); continue }
    if (rawLine.startsWith("\t") && commitSet.has(currentSha)) {
      const norm = normalizeCleanRoomLine(rawLine.slice(1))
      if (norm.replace(/\s/g, "").length >= 20) out.add(norm)
    }
  }
}
function computeExcludedLines(sourceRepo: string, excludedCommits: readonly string[]): Set<string> {
  const baselineSha = execFileSync("git", ["rev-parse", "d816987^{commit}"], { cwd: sourceRepo, encoding: "utf8" }).trim()
  const key = `${path.resolve(sourceRepo)}::${baselineSha}::${excludedCommits.join(",")}`
  const cached = excludedLinesCache.get(key)
  if (cached) return cached
  const commitSet = new Set(excludedCommits.map((c) => c.toLowerCase())); const excludedLines = new Set<string>()
  for (const rel of execFileSync("git", ["ls-tree", "-r", "--name-only", "d816987"], { cwd: sourceRepo, encoding: "utf8" }).split(/\r?\n/).filter(Boolean)) {
    if (BINARY_EXTS.has(path.extname(rel).toLowerCase())) continue
    try { addBlameLines(execFileSync("git", ["blame", "--line-porcelain", "d816987", "--", rel], { cwd: sourceRepo, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }), commitSet, excludedLines) } catch { /* unblameable */ }
  }
  excludedLinesCache.set(key, excludedLines)
  return excludedLines
}
function validateExcludedCommitIds(sourceRepo: string, commitsRaw: string, errors: string[]): string[] {
  if (!commitsRaw) return []
  let hasBaseline = false
  try { execFileSync("git", ["cat-file", "-e", "d816987^{commit}"], { cwd: sourceRepo, stdio: "ignore" }); hasBaseline = true } catch { errors.push("Cannot resolve baseline commit d816987") }
  const rawIds = commitsRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  const fullHex = Array.from(new Set(rawIds)).filter((id) => /^[0-9a-f]{40}$/.test(id))
  if (fullHex.length < 3 || fullHex.length !== rawIds.length) { errors.push("CS_RELEASE_EXCLUDED_COMMITS must list >= 3 distinct 40-char IDs"); return [] }
  if (!hasBaseline) return []
  for (const sha of fullHex) { try { execFileSync("git", ["merge-base", "--is-ancestor", sha, "d816987"], { cwd: sourceRepo, stdio: "ignore" }) } catch { errors.push(`Excluded commit ${sha} is not an ancestor of d816987`) } }
  return fullHex
}
function validateCleanRoomInputs(options: ReleaseCheckOptions, env: Readonly<Record<string, string | undefined>>, out: { readonly errors: string[]; readonly skips: string[] }): CleanRoomCtx {
  const allowedAuthors = new Set((env.CS_RELEASE_AUTHORS ?? "").split(",").map((s) => s.trim()).filter(Boolean))
  const namesRaw = (env.CS_RELEASE_EXCLUDED_NAMES ?? "").trim(); const commitsRaw = (env.CS_RELEASE_EXCLUDED_COMMITS ?? "").trim()
  let excludedNameRegex: RegExp | null = null
  if (namesRaw) { try { excludedNameRegex = new RegExp(namesRaw, "i") } catch { out.errors.push("Invalid CS_RELEASE_EXCLUDED_NAMES regex") } }
  if (options.publicCi) { out.skips.push("skipped: public-ci (clean-room-line-check)"); return { allowedAuthors, excludedNameRegex, validatedCommits: [] } }
  if (allowedAuthors.size === 0) out.errors.push("Missing required CS_RELEASE_AUTHORS")
  if (!namesRaw) out.errors.push("Missing required CS_RELEASE_EXCLUDED_NAMES")
  if (!commitsRaw) out.errors.push("Missing required CS_RELEASE_EXCLUDED_COMMITS")
  if (!options.sourceRepo || !existsSync(options.sourceRepo)) { out.errors.push("Missing required --source-repo in release mode"); return { allowedAuthors, excludedNameRegex, validatedCommits: [] } }
  return { allowedAuthors, excludedNameRegex, validatedCommits: validateExcludedCommitIds(options.sourceRepo, commitsRaw, out.errors) }
}
function checkRuleTableJson(rel: string, fullPath: string, errors: string[]): void {
  try {
    const table = JSON.parse(readFileSync(fullPath, "utf8")) as { readonly candidate?: boolean; readonly measure?: unknown; readonly rules?: readonly { readonly task?: string; readonly gate?: unknown; readonly measure?: unknown }[] }
    if (table.candidate === true) errors.push(`Shipped rule table has candidate: true: ${rel}`)
    if (table.measure !== undefined) errors.push(`Shipped rule table carries measure field: ${rel}`)
    for (const rule of table.rules ?? []) {
      if (rule.measure !== undefined) errors.push(`Shipped rule row carries measure field in ${rel}`)
      const gated = rule.task === "extract.chart.series" || rule.task === "extract.table.cells" || Boolean(rule.task?.startsWith("answer."))
      if (gated && !rule.gate) errors.push(`Gated task "${rule.task ?? ""}" missing gate record in ${rel}`)
    }
  } catch { errors.push(`Malformed rule table JSON: ${rel}`) }
}
function checkFilePathRules(rel: string, allowlist: readonly RegExp[], errors: string[]): void {
  const base = path.posix.basename(rel)
  if (EXERCISE_FILES.has(rel) || EXERCISE_FILES.has(base)) errors.push(`Forbidden exercise-only file: ${rel}`)
  if (base.startsWith(".env") && rel !== ".env.example") errors.push(`Forbidden env file present: ${rel}`)
  if (rel.toLowerCase().endsWith(".webm") || rel.startsWith("private/")) errors.push(`Forbidden file: ${rel}`)
  if (rel.startsWith("eval/recordings/") && !rel.startsWith("eval/recordings/t1/") && !rel.startsWith("eval/recordings/release/")) errors.push(`Forbidden private recording: ${rel}`)
  if (allowlist.length > 0 && !allowlist.some((re) => re.test(rel))) errors.push(`File outside release/allowlist.txt: ${rel}`)
}
function checkEvalPlaceholder(rel: string, fullPath: string, ctx: { readonly smoke: boolean; readonly errors: string[]; readonly warnings: string[] }): void {
  if (!(rel.startsWith("eval/calibration/") || rel.startsWith("eval/densities/")) || !rel.endsWith(".json")) return
  const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as { readonly placeholder?: boolean }
  if (parsed.placeholder === true) (ctx.smoke ? ctx.warnings : ctx.errors).push(`Placeholder eval data file: ${rel}`)
}
function checkFileContentRules(rel: string, fullPath: string, ctx: { readonly denylist: Set<string>; readonly creds: readonly string[]; readonly nameRe: RegExp | null; readonly smoke: boolean; readonly errors: string[]; readonly warnings: string[] }): void {
  if (ctx.denylist.size > 0 && ctx.denylist.has(sha256File(fullPath))) ctx.errors.push(`File matches denylisted hash: ${rel}`)
  if (!BINARY_EXTS.has(path.extname(rel).toLowerCase())) {
    const text = readFileSync(fullPath, "utf8")
    if (ctx.nameRe?.test(text)) ctx.errors.push(`Excluded name pattern matched in file: ${rel}`)
    if (ctx.creds.some((c) => text.includes(c))) ctx.errors.push(`Literal credential value detected in file: ${rel}`)
  }
  checkEvalPlaceholder(rel, fullPath, ctx)
  if (rel.startsWith("config/routes/") && rel.endsWith(".json")) checkRuleTableJson(rel, fullPath, ctx.errors)
}
function checkCommitLogEntry(entry: string, ctx: CleanRoomCtx & { readonly errors: string[] }): void {
  const [author, committer, body] = entry.split("\x1f")
  if (ctx.allowedAuthors.size > 0 && !ctx.allowedAuthors.has(author)) ctx.errors.push(`Foreign commit author: ${author}`)
  if (ctx.allowedAuthors.size > 0 && !ctx.allowedAuthors.has(committer)) ctx.errors.push(`Foreign commit committer: ${committer}`)
  if (ctx.excludedNameRegex && (ctx.excludedNameRegex.test(author) || ctx.excludedNameRegex.test(committer) || ctx.excludedNameRegex.test(body))) ctx.errors.push(`Excluded name matched in git metadata (${author})`)
}
function checkGitHistoryBlobs(exportDir: string, nameRe: RegExp | null, errors: string[]): void {
  if (!nameRe) return
  for (const rev of execFileSync("git", ["rev-list", "--all"], { cwd: exportDir, encoding: "utf8" }).split(/\r?\n/).filter(Boolean)) {
    try { const hit = execFileSync("git", ["grep", "-I", "-i", "-E", "-l", nameRe.source, rev], { cwd: exportDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); if (hit) errors.push(`Excluded name matched in history blob: ${hit.split("\n")[0]}`) } catch { /* no match */ }
  }
}
function checkGitExport(exportDir: string, options: ReleaseCheckOptions, ctx: CleanRoomCtx & { readonly errors: string[] }): void {
  if (options.initialExport) {
    const count = Number(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: exportDir, encoding: "utf8" }).trim())
    if (count !== 1) ctx.errors.push(`--initial-export requires 1 commit (found ${String(count)})`)
    const remotes = execFileSync("git", ["remote"], { cwd: exportDir, encoding: "utf8" }).trim()
    if (remotes.length > 0) ctx.errors.push(`--initial-export refuses remotes (${remotes})`)
  }
  for (const entry of execFileSync("git", ["log", "--all", "--format=%an <%ae>%x1f%cn <%ce>%x1f%B%x1e"], { cwd: exportDir, encoding: "utf8" }).split("\x1e").map((s) => s.trim()).filter(Boolean)) checkCommitLogEntry(entry, ctx)
  checkGitHistoryBlobs(exportDir, ctx.excludedNameRegex, ctx.errors)
}
function checkCleanRoomLines(exportDir: string, files: readonly string[], ctx: { readonly sourceRepo: string; readonly commits: readonly string[]; readonly errors: string[] }): void {
  const excludedLines = computeExcludedLines(ctx.sourceRepo, ctx.commits)
  for (const rel of files) {
    if (BINARY_EXTS.has(path.extname(rel).toLowerCase()) || rel === "THIRD_PARTY_LICENSES" || rel === "package-lock.json") continue
    const lines = readFileSync(path.join(exportDir, rel), "utf8").split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const norm = normalizeCleanRoomLine(lines[i])
      if (norm.replace(/\s/g, "").length >= 20 && excludedLines.has(norm)) ctx.errors.push(`Clean-room line match at ${rel}:${String(i + 1)}`)
    }
  }
}
function checkFinalPortMap(sourceRepo: string | undefined, errors: string[]): void {
  const p = sourceRepo ? path.join(sourceRepo, "tests/fixtures/legacy-port-map.json") : ""
  if (!p || !existsSync(p)) return
  for (const row of JSON.parse(readFileSync(p, "utf8")) as readonly { readonly file: string; readonly title: string; readonly status: string }[]) { if (row.status === "open") errors.push(`--final refuses export: open legacy-port-map row ${row.file}::${row.title}`) }
}
function checkFinalMilestones(criteriaCfg: CriteriaConfig | null, errors: string[]): void {
  if (!criteriaCfg) { errors.push("--final requires criteria.milestones.json"); return }
  const byId = new Map(criteriaCfg.milestones.map((m) => [m.id, m]))
  for (const reqId of FINAL_MILESTONES) { if (!byId.get(reqId)?.closedAt) errors.push(`--final refuses export: milestone ${reqId} is not closed`) }
}
function checkFinalRelease(options: ReleaseCheckOptions, criteriaCfg: CriteriaConfig | null, ctx: { readonly exportDir: string; readonly hasGit: boolean; readonly errors: string[]; readonly skips: string[] }): void {
  if (!options.attestDir || !existsSync(options.attestDir)) ctx.errors.push("--final requires --attest <dir>")
  if (!options.sourceRepo || !existsSync(options.sourceRepo)) ctx.errors.push("--final requires --source-repo <dir>")
  checkFinalMilestones(criteriaCfg, ctx.errors); checkFinalPortMap(options.sourceRepo, ctx.errors)
  if (ctx.skips.length > 0) ctx.errors.push(`--final refuses skipped checks: ${ctx.skips.join(", ")}`)
  if (ctx.errors.length === 0 && options.attestDir && options.sourceRepo && ctx.hasGit) {
    writeFileSync(path.join(options.attestDir, "export.json"), `${JSON.stringify({ integrationCommit: gitText(["rev-parse", "HEAD"], options.sourceRepo), exportCommit: gitText(["rev-parse", "HEAD"], ctx.exportDir), tree: gitText(["rev-parse", "HEAD^{tree}"], ctx.exportDir) }, null, 2)}\n`, "utf8")
  }
}
function runTreeChecks(exportDir: string, options: ReleaseCheckOptions, ctx: { readonly env: Readonly<Record<string, string | undefined>>; readonly cr: CleanRoomCtx; readonly errors: string[]; readonly warnings: string[] }): readonly string[] {
  const allowlist = loadAllowlist(exportDir)
  if (allowlist.length === 0) ctx.errors.push("Missing or empty release/allowlist.txt")
  const { files, nestedGitDirs } = walkTree(exportDir)
  for (const n of nestedGitDirs) ctx.errors.push(`Nested .git directory found: ${n}`)
  const denylist = new Set(ctx.env.CS_RELEASE_DENYLIST && existsSync(ctx.env.CS_RELEASE_DENYLIST) ? readFileSync(ctx.env.CS_RELEASE_DENYLIST, "utf8").split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter((s) => /^[0-9a-f]{64}$/.test(s)) : [])
  const creds = Object.entries(ctx.env).filter(([k, v]) => Boolean(v && v.trim().length >= 8 && (k === "OPENROUTER_API_KEY" || (k.startsWith("CS_") && /(SECRET|KEY|TOKEN|PASSWORD)/i.test(k))))).map(([, v]) => (v ?? "").trim())
  for (const rel of files) { checkFilePathRules(rel, allowlist, ctx.errors); checkFileContentRules(rel, path.join(exportDir, rel), { denylist, creds, nameRe: ctx.cr.excludedNameRegex, smoke: Boolean(options.smoke), errors: ctx.errors, warnings: ctx.warnings }) }
  return files
}
function runPostTreeChecks(exportDir: string, options: ReleaseCheckOptions, ctx: { readonly files: readonly string[]; readonly cr: CleanRoomCtx; readonly errors: string[]; readonly skips: string[] }): void {
  const hasGit = existsSync(path.join(exportDir, ".git"))
  const sec = checkSecrets(exportDir, { scanGitHistory: hasGit, requireGitleaks: true })
  if (!sec.ok) ctx.errors.push(`Secret scan failed: ${sec.output}`)
  if (hasGit) checkGitExport(exportDir, options, { ...ctx.cr, errors: ctx.errors })
  else if (options.initialExport) ctx.errors.push("--initial-export requires an initialized git repository")
  if (!options.publicCi && options.sourceRepo && ctx.cr.validatedCommits.length >= 3) checkCleanRoomLines(exportDir, ctx.files, { sourceRepo: options.sourceRepo, commits: ctx.cr.validatedCommits, errors: ctx.errors })
  const cp = path.join(exportDir, "criteria.milestones.json")
  const cfg = existsSync(cp) ? (JSON.parse(readFileSync(cp, "utf8")) as CriteriaConfig) : null
  if (options.attestDir && cfg) ctx.errors.push(...checkAttestDir(cfg, options.attestDir).errors)
  if (options.finalRelease) checkFinalRelease(options, cfg, { exportDir, hasGit, errors: ctx.errors, skips: ctx.skips })
}
export function releaseCheck(options: ReleaseCheckOptions): ReleaseCheckResult {
  const env = options.env ?? process.env; const errors: string[] = []; const warnings: string[] = []; const skips: string[] = []; const exportDir = path.resolve(options.exportDir)
  const cr = validateCleanRoomInputs(options, env, { errors, skips })
  if (errors.length > 0 && !options.publicCi) return { ok: false, errors, warnings, skips }
  const files = runTreeChecks(exportDir, options, { env, cr, errors, warnings })
  errors.push(...validatePdfManifest(exportDir).errors)
  if (existsSync(path.join(exportDir, "sample-corpus/manifest.json"))) errors.push(...validateSampleManifest(exportDir).errors)
  runPostTreeChecks(exportDir, options, { files, cr, errors, skips })
  return { ok: errors.length === 0, errors, warnings, skips }
}
const argValue = (argv: readonly string[], flag: string): string | undefined => { const i = argv.indexOf(flag); return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined }
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2); const initDir = argValue(argv, "--initial-export"); const src = argValue(argv, "--source-repo"); const att = argValue(argv, "--attest")
  const res = releaseCheck({ exportDir: path.resolve(initDir ?? argValue(argv, "--dir") ?? process.cwd()), sourceRepo: src ? path.resolve(src) : undefined, attestDir: att ? path.resolve(att) : undefined, initialExport: Boolean(initDir), smoke: argv.includes("--smoke"), finalRelease: argv.includes("--final"), publicCi: argv.includes("--public-ci") })
  for (const s of res.skips) console.log(s)
  for (const w of res.warnings) console.warn(`WARNING: ${w}`)
  if (!res.ok) { for (const e of res.errors) console.error(`ERROR: ${e}`); process.exit(1) }
  console.log("release:check OK")
}
