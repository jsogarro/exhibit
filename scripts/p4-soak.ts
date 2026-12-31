import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import BetterSqlite3 from "better-sqlite3"

import { createPosixSandboxRunner } from "../core/adapters/pdf-poppler/sandbox"
import type { Principal } from "../core/application/local/principal"
import type { GatewayTransport } from "../core/application/ports/gateway"
import type { PdfProcessor } from "../core/application/ports/pdf"
import type { SandboxRunner } from "../core/application/ports/sandbox"
import { BudgetExhaustedError } from "../core/application/usage/caps"
import { compose, prepareCorpusDataRoot, type AppContainer } from "../core/compose"
import { loadConfig } from "../core/config/load"
import type { Id } from "../core/domain/ids"
import {
  applyWorkspaceSpendCap,
  assertWithinSpendCap,
  bytesToStream,
  drainSoakJobs,
  listAllJobs,
  sumDirectoryBytes,
  TASK_STAGE1_DETECT,
} from "./lib/p4-soak-runtime"
import { BudgetExceededError, createPaidPreflight, parsePaidCliFlags, type PlannedCall } from "./lib/paid-preflight"

export { drainSoakJobs }

export interface SoakTolerance {
  readonly relTolerance: number
  readonly absTolerance: number
  readonly minAggregateRecall: number
}

export interface SoakCorpusDocument {
  readonly filename: string
  readonly bytes: Uint8Array
  readonly expectedItems: number
}

export interface P4SoakOptions {
  readonly dataRoot: string
  readonly planPath: string
  readonly outPath: string
  readonly documents: readonly SoakCorpusDocument[]
  readonly gatewayTransport?: GatewayTransport
  readonly pdf?: PdfProcessor
  readonly sandbox?: SandboxRunner
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly maxUsd?: number
}

export interface P4SoakCliDeps {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly gatewayTransport?: GatewayTransport
  readonly pdf?: PdfProcessor
  readonly log?: (line: string) => void
  readonly errorLog?: (line: string) => void
}

export interface P4SoakReport {
  readonly tolerance: SoakTolerance
  readonly documents: readonly {
    readonly filename: string
    readonly expectedItems: number
    readonly actualItems: number
    readonly withinTolerance: boolean
    readonly published: boolean
  }[]
  readonly aggregateRecall: number
  readonly crashConvergence: Readonly<
    Record<string, { readonly crashed: boolean; readonly converged: boolean; readonly attempts: number }>
  >
  readonly sandboxLevel: "full" | "limited"
  readonly bytesPerPage: number
  readonly bytesPerItem: number
  readonly observations: number
  // Catalog pages (table and its indexes) holding observation rows, divided by the row count.
  readonly bytesPerObservation: number
  readonly stalledJobs: readonly { readonly id: string; readonly type: string; readonly state: string }[]
  readonly passed: boolean
}

function observationStorage(dataRoot: string): { readonly count: number; readonly bytes: number } {
  const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
  try {
    const { count } = db.prepare("select count(*) as count from observation").get() as { count: number }
    const { bytes } = db.prepare(
      "select coalesce(sum(d.pgsize), 0) as bytes from dbstat d join sqlite_schema m on m.name = d.name where m.tbl_name = 'observation'",
    ).get() as { bytes: number }
    return { count, bytes }
  } finally {
    db.close()
  }
}

const CRASH_JOB_TYPES = ["ingest.preflight", "ingest.extract_version", "ingest.publish_version"] as const

export function parseSoakTolerancePlan(planText: string): SoakTolerance {
  const trimmed = planText.trim()
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Partial<SoakTolerance>
    return { relTolerance: parsed.relTolerance ?? 0.1, absTolerance: parsed.absTolerance ?? 2, minAggregateRecall: parsed.minAggregateRecall ?? 0.95 }
  }
  const readNum = (key: string, fallback: number): number => {
    const m = new RegExp(`${key}\\s*[:=]\\s*([0-9]+(?:\\.[0-9]+)?)`, "i").exec(planText)
    return m ? Number(m[1]) : fallback
  }
  return { relTolerance: readNum("relTolerance", 0.1), absTolerance: readNum("absTolerance", 2), minAggregateRecall: readNum("minAggregateRecall", 0.95) }
}

function isWithinTolerance(actual: number, expected: number, tol: SoakTolerance): boolean {
  return Math.abs(actual - expected) <= Math.max(tol.absTolerance, expected * tol.relTolerance)
}

async function enqueueSoakDocuments(params: {
  readonly container: AppContainer
  readonly principal: Principal
  readonly documents: readonly SoakCorpusDocument[]
}): Promise<{ readonly inboxByFile: Map<string, Id<"up">>; readonly totalPages: number }> {
  const ingest = params.container.services.ingest
  if (!ingest) throw new Error("Ingest service unavailable")
  const inboxByFile = new Map<string, Id<"up">>()
  let totalPages = 0
  for (let i = 0; i < params.documents.length; i += 1) {
    const doc = params.documents[i]
    const sha256 = createHash("sha256").update(doc.bytes).digest("hex")
    const session = await ingest.createUpload(params.principal, { filename: doc.filename, bytes: doc.bytes.byteLength, sha256 }, { requestId: `soak-create-${String(i)}` })
    await ingest.uploadContent(params.principal, { inboxItemId: session.id, stream: bytesToStream(doc.bytes) }, { requestId: `soak-put-${String(i)}` })
    const comp = await ingest.completeUpload(params.principal, { inboxItemId: session.id, autoStart: true }, { requestId: `soak-comp-${String(i)}` })
    totalPages += comp.estimate.pages
    inboxByFile.set(doc.filename, session.id)
  }
  return { inboxByFile, totalPages }
}

async function collectSoakDocResults(params: {
  readonly container: AppContainer
  readonly principal: Principal
  readonly documents: readonly SoakCorpusDocument[]
  readonly inboxByFile: ReadonlyMap<string, Id<"up">>
  readonly tolerance: SoakTolerance
}) {
  const ingest = params.container.services.ingest
  const docResults = []
  let sumExpected = 0
  let sumMatched = 0
  let totalItems = 0
  for (const doc of params.documents) {
    const upId = params.inboxByFile.get(doc.filename)
    const inbox = upId && ingest ? await ingest.getUpload(params.principal, upId) : null
    const dvId = inbox?.documentVersionId ?? null
    const items = dvId && params.container.services.items ? await params.container.services.items.listByDocumentVersion(params.principal, dvId) : []
    const actualItems = items.length
    totalItems += actualItems
    sumExpected += doc.expectedItems
    sumMatched += Math.min(actualItems, doc.expectedItems)
    docResults.push({
      filename: doc.filename, expectedItems: doc.expectedItems, actualItems,
      withinTolerance: isWithinTolerance(actualItems, doc.expectedItems, params.tolerance),
      published: inbox?.state === "ready" && dvId !== null,
    })
  }
  return { docResults, totalItems, aggregateRecall: sumExpected > 0 ? sumMatched / sumExpected : 1 }
}

export async function runP4Soak(options: P4SoakOptions): Promise<P4SoakReport> {
  const tolerance = parseSoakTolerancePlan(readFileSync(options.planPath, "utf8"))
  let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
  const clock = { now: () => new Date(nowMs) }
  await prepareCorpusDataRoot(options.dataRoot, { clock })

  const crashMap = new Map(CRASH_JOB_TYPES.map((t) => [t as string, { crashed: false, converged: false, attempts: 0 }]))
  const sandbox = options.sandbox ?? createPosixSandboxRunner({ mode: "auto" })
  const sandboxLevel = await sandbox.probe()
  // The soak approves every corpus document; the runtime --max-usd cap is what bounds spend.
  const docApprovalUsd = "1000"
  const config = loadConfig({
    ...options.env,
    CS_DATA_ROOT: options.dataRoot,
    CS_DATA_ROOT_FILE: undefined,
    CS_INGEST_AUTO_APPROVE_USD: docApprovalUsd,
    CS_INGEST_AUTO_APPROVE_USD_FILE: undefined,
    CS_INGEST_MAX_USD_PER_DOCUMENT: docApprovalUsd,
    CS_INGEST_MAX_USD_PER_DOCUMENT_FILE: undefined,
  }).config
  const container = compose(config, {
    clock, role: "worker", sandbox, pdf: options.pdf, gatewayTransport: options.gatewayTransport,
    onJobAttempt: (jobType, attempt) => {
      const entry = crashMap.get(jobType)
      if (!entry) return
      entry.attempts = Math.max(entry.attempts, attempt)
      if (!entry.crashed && attempt === 1) {
        entry.crashed = true
        throw Object.assign(new Error(`Injected P4 soak crash on ${jobType}`), { code: "soak_crash_injected", retryable: true })
      }
    },
  })

  try {
    const principal = await container.localPrincipal.getLocalPrincipal()
    const limitMicros =
      options.maxUsd === undefined ? undefined : await applyWorkspaceSpendCap(container, principal, options.maxUsd)
    const { inboxByFile, totalPages } = await enqueueSoakDocuments({ container, principal, documents: options.documents })
    const { capDenied, stalledJobs } = await drainSoakJobs({
      container,
      principal,
      advanceClock: (ms) => { nowMs += ms },
      enforceCap: limitMicros !== undefined,
    })
    if (limitMicros !== undefined && options.maxUsd !== undefined) {
      await assertWithinSpendCap({ container, principal, now: clock.now(), maxUsd: options.maxUsd, limitMicros, capDenied })
    }

    const allJobsAfter = await listAllJobs(container, principal)
    for (const t of CRASH_JOB_TYPES) {
      const jobsOfType = allJobsAfter.filter((j) => j.type === t)
      const entry = crashMap.get(t)
      if (entry) entry.converged = entry.crashed && jobsOfType.length > 0 && jobsOfType.every((j) => j.state === "succeeded")
    }
    const { docResults, totalItems, aggregateRecall } = await collectSoakDocResults({ container, principal, documents: options.documents, inboxByFile, tolerance })
    const blobBytes = sumDirectoryBytes(path.join(options.dataRoot, "blobs"))
    const observations = observationStorage(options.dataRoot)
    const crashConvergence = Object.fromEntries(crashMap.entries())
    const stalledSummary = stalledJobs.map((j) => ({ id: j.id, type: j.type, state: j.state }))
    const report: P4SoakReport = {
      tolerance, documents: docResults, aggregateRecall, crashConvergence, sandboxLevel,
      bytesPerPage: totalPages > 0 ? Math.round(blobBytes / totalPages) : 0,
      bytesPerItem: totalItems > 0 ? Math.round(blobBytes / totalItems) : 0,
      observations: observations.count,
      bytesPerObservation: observations.count > 0 ? Math.round(observations.bytes / observations.count) : 0,
      stalledJobs: stalledSummary,
      passed: stalledSummary.length === 0 && CRASH_JOB_TYPES.every((t) => crashMap.get(t)?.converged === true) && docResults.every((d) => d.published && d.withinTolerance) && aggregateRecall >= tolerance.minAggregateRecall,
    }
    mkdirSync(path.dirname(options.outPath), { recursive: true })
    writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    return report
  } finally {
    await container.close()
  }
}

function argVal(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : undefined
}

export async function runP4SoakCli(argv: readonly string[], deps: P4SoakCliDeps = {}): Promise<number> {
  const errorLog = deps.errorLog ?? ((line: string) => { console.error(line) })
  const dataRoot = argVal(argv, "--data-root")
  const planPath = argVal(argv, "--plan")
  const outPath = argVal(argv, "--out")
  const corpusDir = argVal(argv, "--corpus")
  const refPath = argVal(argv, "--reference")
  if (!dataRoot || !planPath || !outPath || !corpusDir) {
    errorLog("Usage: tsx scripts/p4-soak.ts --data-root <dir> --plan <file> --corpus <dir> --max-usd <usd> --budget <name> --out <file> [--reference <json>]")
    return 1
  }
  const paidFlags = parsePaidCliFlags(argv)
  const expectedByFile: Record<string, number> = refPath && existsSync(refPath) ? (JSON.parse(readFileSync(refPath, "utf8")) as Record<string, number>) : {}
  const documents: SoakCorpusDocument[] = readdirSync(corpusDir).filter((f) => f.toLowerCase().endsWith(".pdf")).toSorted().map((filename) => ({
    filename, bytes: new Uint8Array(readFileSync(path.join(corpusDir, filename))), expectedItems: expectedByFile[filename] ?? 0,
  }))
  const calls: PlannedCall[] = documents.map((d) => ({ task: TASK_STAGE1_DETECT, provider: "openrouter", model: "google/gemini-2.5-flash-lite", caseId: d.filename, priceCeilingUsd: 0.25, maxRetries: 1 }))
  try {
    createPaidPreflight({ maxUsd: paidFlags.maxUsd, budget: paidFlags.budget, calls, dataRoot, log: deps.log })
    const report = await runP4Soak({
      dataRoot, planPath, outPath, documents,
      env: deps.env ?? process.env, maxUsd: paidFlags.maxUsd,
      gatewayTransport: deps.gatewayTransport, pdf: deps.pdf,
    })
    if (report.stalledJobs.length > 0) {
      const types = report.stalledJobs.map((j) => `${j.type}(${j.state})`).join(", ")
      errorLog(`P4 soak drain stalled with ${String(report.stalledJobs.length)} unfinished job(s): ${types}`)
      return 1
    }
    return report.passed ? 0 : 1
  } catch (err) {
    if (err instanceof BudgetExceededError || err instanceof BudgetExhaustedError) {
      errorLog(err.message)
      return 1
    }
    throw err
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const exitCode = await runP4SoakCli(process.argv.slice(2))
  if (exitCode !== 0) process.exit(exitCode)
}
