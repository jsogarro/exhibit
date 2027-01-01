import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { z } from "zod"

import { nodeHasher } from "../../core/adapters/hash"
import { computeRowVersion, computeTableVersion } from "../../core/domain/ai/jcs"
import { verifyAuthenticGateProof } from "../../core/domain/ai/proof"
import { RuleRowSchema, RunSummarySchema, type RuleRow } from "../../core/domain/ai/rule-table"
import { AnswerDraftSchema, ChatAnswerDraftSchema } from "../../core/domain/answer/draft.schema"
import { PlanSchema } from "../../core/domain/answer/plan.schema"

const ANSWER_BINDING_SPECS: Readonly<
  Record<string, { readonly promptFile: string; readonly allowedSchemaShas: readonly string[] }>
> = {
  "answer.plan": {
    promptFile: "answer-plan.md",
    allowedSchemaShas: [nodeHasher.sha256(JSON.stringify(z.toJSONSchema(PlanSchema)))],
  },
  "answer.write": {
    promptFile: "answer-write.md",
    allowedSchemaShas: [
      nodeHasher.sha256(JSON.stringify(z.toJSONSchema(ChatAnswerDraftSchema))),
      nodeHasher.sha256(JSON.stringify(z.toJSONSchema(AnswerDraftSchema))),
    ],
  },
}

function readAnswerBinding(
  task: string,
  exportDir: string,
  errors: string[],
): { readonly expectedPromptSha256?: string; readonly allowedSchemaShas?: readonly string[] } {
  const spec = ANSWER_BINDING_SPECS[task]
  if (!spec) return {}
  const promptPath = path.join(exportDir, "config/prompts", spec.promptFile)
  if (!existsSync(promptPath)) {
    errors.push(`Missing required prompt file config/prompts/${spec.promptFile} for task "${task}"`)
    return { allowedSchemaShas: spec.allowedSchemaShas }
  }
  return {
    allowedSchemaShas: spec.allowedSchemaShas,
    expectedPromptSha256: nodeHasher.sha256(readFileSync(promptPath, "utf8")),
  }
}

function computeShippedTableVersion(rules: readonly Record<string, unknown>[]): string | undefined {
  const rows: (RuleRow & { readonly rowVersion: string })[] = []
  for (const raw of rules) {
    const parsed = RuleRowSchema.safeParse(raw)
    if (!parsed.success) return
    rows.push({ ...parsed.data, rowVersion: computeRowVersion(parsed.data, nodeHasher) })
  }
  return computeTableVersion(rows, nodeHasher)
}

function selectExpectedSchemaSha(allowedShas: readonly string[] | undefined, actualSha: string): string | undefined {
  return allowedShas?.includes(actualSha) ? actualSha : allowedShas?.[0]
}

function verifyShippedGatedRow(ctx: {
  readonly rule: Record<string, unknown>
  readonly rel: string
  readonly exportDir: string
  readonly tableVersion?: string
  readonly errors: string[]
}): void {
  const parsedRow = RuleRowSchema.safeParse(ctx.rule)
  if (!parsedRow.success || !parsedRow.data.gate) {
    ctx.errors.push(`Gated task "${typeof ctx.rule.task === "string" ? ctx.rule.task : ""}" missing gate record in ${ctx.rel}`)
    return
  }
  if (!ctx.tableVersion) {
    ctx.errors.push(`Cannot verify gate proof in ${ctx.rel}: tableVersion could not be computed due to malformed rule row`)
    return
  }
  const runId = parsedRow.data.gate.run
  const summaryPath = /[/\\]|\.\./.test(runId) ? "" : path.join(ctx.exportDir, "eval/runs", `${runId}.json`)
  if (!summaryPath || !existsSync(summaryPath)) {
    ctx.errors.push(`Gated row "${parsedRow.data.id}" references missing eval run summary "${runId}" in ${ctx.rel}`)
    return
  }
  try {
    const parsedSummary = RunSummarySchema.safeParse(JSON.parse(readFileSync(summaryPath, "utf8")))
    if (!parsedSummary.success) {
      ctx.errors.push(`Invalid eval run summary "${runId}" for ${ctx.rel}`)
      return
    }
    const binding = readAnswerBinding(parsedRow.data.task, ctx.exportDir, ctx.errors)
    const proof = verifyAuthenticGateProof({
      row: parsedRow.data,
      summary: parsedSummary.data,
      tableVersion: ctx.tableVersion,
      expectedPromptSha256: binding.expectedPromptSha256,
      expectedSchemaSha256: selectExpectedSchemaSha(binding.allowedSchemaShas, parsedSummary.data.schemaSha256),
    })
    if (!proof.ok) ctx.errors.push(`Unverified gate proof in ${ctx.rel}: ${proof.reason}`)
  } catch {
    ctx.errors.push(`Malformed eval run summary "${runId}" for ${ctx.rel}`)
  }
}

export function checkShippedRuleTableProof(ctx: {
  readonly rel: string
  readonly fullPath: string
  readonly exportDir: string
  readonly errors: string[]
}): void {
  try {
    const table = JSON.parse(readFileSync(ctx.fullPath, "utf8")) as {
      readonly candidate?: boolean
      readonly measure?: unknown
      readonly rules?: readonly Record<string, unknown>[]
    }
    if (table.candidate === true) ctx.errors.push(`Shipped rule table has candidate: true: ${ctx.rel}`)
    if (table.measure !== undefined) ctx.errors.push(`Shipped rule table carries measure field: ${ctx.rel}`)
    const rules = table.rules ?? []
    const tableVersion = computeShippedTableVersion(rules)
    for (const rule of rules) {
      if (rule.measure !== undefined) ctx.errors.push(`Shipped rule row carries measure field in ${ctx.rel}`)
      const task = typeof rule.task === "string" ? rule.task : ""
      if (task === "extract.chart.series" || task === "extract.table.cells" || task.startsWith("answer.")) {
        verifyShippedGatedRow({ rule, rel: ctx.rel, exportDir: ctx.exportDir, tableVersion, errors: ctx.errors })
      }
    }
  } catch {
    ctx.errors.push(`Malformed rule table JSON: ${ctx.rel}`)
  }
}
