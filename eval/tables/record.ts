import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { z } from "zod"

import { decideP2bMethod, TABLE_METHODS, type TableMethodId } from "./rule"

export const P2B_MIN_ANNOTATED_TABLES = 100

const MethodSummarySchema = z
  .object({
    tableIds: z.array(z.string().min(1)).min(1),
    totalCells: z.number().int().min(1),
    matchedCells: z.number().int().min(0),
    cellExactMatchWithHeaderBindingPct: z.number().min(0).max(100),
  })
  .strict()

const P2bRecordSchema = z
  .object({
    kind: z.literal("p2b"),
    generatedAt: z.string().min(1),
    tableIds: z.array(z.string().min(1)).min(1),
    methods: z.record(z.string(), MethodSummarySchema),
    pairedDoclingVsTs: z
      .object({
        wins: z.number().int().min(0),
        losses: z.number().int().min(0),
        ties: z.number().int().min(0),
        wilsonLowerBound: z.number(),
      })
      .strict(),
    optionalContainer: z.boolean(),
    verdict: z.enum(["poppler-grid-vlm", "docling"]),
  })
  .strict()

export type P2bRecord = z.infer<typeof P2bRecordSchema>

export interface P2bValidationResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

function sameIdSet(expected: ReadonlySet<string>, candidate: readonly string[]): boolean {
  if (candidate.length !== expected.size) {
    return false
  }
  const seen = new Set(candidate)
  if (seen.size !== expected.size) {
    return false
  }
  for (const id of expected) {
    if (!seen.has(id)) {
      return false
    }
  }
  return true
}

function validateMethodEntries(
  record: P2bRecord,
  expectedIds: ReadonlySet<string>,
  errors: string[],
): void {
  const actualKeys = Object.keys(record.methods).toSorted()
  const requiredKeys = [...TABLE_METHODS].toSorted()
  if (actualKeys.length !== requiredKeys.length || actualKeys.some((k, i) => k !== requiredKeys[i])) {
    errors.push(
      `Method set must equal {${requiredKeys.join(", ")}} (got {${actualKeys.join(", ")}})`,
    )
    return
  }

  for (const method of TABLE_METHODS) {
    const entry = record.methods[method]
    if (!sameIdSet(expectedIds, entry.tableIds)) {
      errors.push(`Method "${method}" tableIds do not match the shared table id set`)
    }
    if (entry.matchedCells > entry.totalCells) {
      errors.push(`Method "${method}" matchedCells exceeds totalCells`)
    }
    const expectedPct = (entry.matchedCells / entry.totalCells) * 100
    if (Math.abs(entry.cellExactMatchWithHeaderBindingPct - expectedPct) > 1e-3) {
      errors.push(`Method "${method}" cellExactMatchWithHeaderBindingPct disagrees with counts`)
    }
  }
}

export function validateP2bRecord(raw: unknown): P2bValidationResult {
  const parsed = P2bRecordSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }
  }

  const record = parsed.data
  const errors: string[] = []
  const uniqueIds = new Set(record.tableIds)

  if (uniqueIds.size !== record.tableIds.length) {
    errors.push("tableIds must not contain duplicates")
  }
  if (uniqueIds.size < P2B_MIN_ANNOTATED_TABLES) {
    errors.push(
      `P2b requires at least ${String(P2B_MIN_ANNOTATED_TABLES)} annotated tables (got ${String(uniqueIds.size)})`,
    )
  }

  validateMethodEntries(record, uniqueIds, errors)

  if (errors.length === 0) {
    const tsMethod = record.methods["poppler-grid-vlm" as TableMethodId]
    const doclingMethod = record.methods["docling" as TableMethodId]
    const decision = decideP2bMethod({
      tsAccuracyPct: tsMethod.cellExactMatchWithHeaderBindingPct,
      doclingAccuracyPct: doclingMethod.cellExactMatchWithHeaderBindingPct,
      wilsonLowerBound: record.pairedDoclingVsTs.wilsonLowerBound,
      optionalContainer: record.optionalContainer,
    })
    if (record.verdict !== decision.selected) {
      errors.push(
        `Record verdict "${record.verdict}" disagrees with P2b rule verdict "${decision.selected}"`,
      )
    }
  }

  return { ok: errors.length === 0, errors }
}

export function checkCommittedP2bRecordIfM1Closed(rootDir: string): {
  readonly ok: boolean
  readonly skipped: boolean
  readonly errors: readonly string[]
} {
  const milestonesPath = path.join(rootDir, "criteria.milestones.json")
  if (!existsSync(milestonesPath)) {
    return { ok: false, skipped: false, errors: ["Missing criteria.milestones.json"] }
  }
  const config = JSON.parse(readFileSync(milestonesPath, "utf8")) as {
    readonly milestones?: readonly { readonly id: string; readonly closedAt: string | null }[]
  }
  const m1 = config.milestones?.find((m) => m.id === "M1")
  if (!m1?.closedAt) {
    return { ok: true, skipped: true, errors: [] }
  }

  const runsDir = path.join(rootDir, "eval", "runs")
  if (!existsSync(runsDir)) {
    return {
      ok: false,
      skipped: false,
      errors: ["M1 is closed but eval/runs/p2b-*.json is missing"],
    }
  }
  const p2bFiles = readdirSync(runsDir)
    .filter((f) => /^p2b-.*\.json$/.test(f))
    .toSorted()

  if (p2bFiles.length === 0) {
    return {
      ok: false,
      skipped: false,
      errors: ["M1 is closed but no eval/runs/p2b-*.json record exists"],
    }
  }

  const latest = path.join(runsDir, p2bFiles[p2bFiles.length - 1])
  const parsed = JSON.parse(readFileSync(latest, "utf8")) as unknown
  const check = validateP2bRecord(parsed)
  return { ok: check.ok, skipped: false, errors: check.errors }
}
