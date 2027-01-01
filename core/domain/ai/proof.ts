import type { RuleRow, RunSummary } from "./rule-table"

const FIXTURE_RUN_RE = /^(?:fixture|mock|fake|placeholder|test)-/i
const PLACEHOLDER_SHA_RE = /^([0-9a-f])\1{63}$/i

export type GateProofOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

export interface VerifyGateProofInput {
  readonly row: Pick<RuleRow, "id" | "task" | "model" | "provider" | "gate">
  readonly summary: RunSummary | undefined
  readonly tableVersion?: string
  readonly expectedPromptSha256?: string
  readonly expectedSchemaSha256?: string
  readonly expectedModel?: string
}

function checkSummaryIdentity(
  row: Pick<RuleRow, "id" | "task" | "model" | "provider" | "gate">,
  summary: RunSummary,
  expectedModel?: string,
): string | null {
  if (summary.result !== "pass") return `Gate run "${summary.runId}" did not pass`
  if (FIXTURE_RUN_RE.test(summary.runId)) return `Gate run "${summary.runId}" is a test fixture approval`
  if (summary.runId !== row.gate?.run || summary.gateId !== row.gate.id) {
    return `Gate run "${summary.runId}" metadata mismatch`
  }
  const sameTarget =
    summary.task === row.task && summary.model === row.model && summary.provider === row.provider.order[0]
  if (!sameTarget) return `Gate run "${summary.runId}" does not match rule "${row.id}"`
  if (expectedModel !== undefined && summary.model !== expectedModel) {
    return `Gate run "${summary.runId}" does not approve actual model "${expectedModel}"`
  }
  if (Object.keys(summary.metrics).length === 0) {
    return `Gate run "${summary.runId}" has no recorded evaluation metrics`
  }
  return null
}

function checkSummaryHashes(
  row: Pick<RuleRow, "task">,
  summary: RunSummary,
  input: Pick<VerifyGateProofInput, "tableVersion" | "expectedPromptSha256" | "expectedSchemaSha256">,
): string | null {
  const hasPlaceholder =
    PLACEHOLDER_SHA_RE.test(summary.tableVersion) ||
    PLACEHOLDER_SHA_RE.test(summary.promptSha256) ||
    PLACEHOLDER_SHA_RE.test(summary.schemaSha256)
  if (hasPlaceholder) return `Gate run "${summary.runId}" contains placeholder SHA-256 digests`
  if (!input.tableVersion) return `Gate run "${summary.runId}" missing required tableVersion binding`
  if (summary.tableVersion !== input.tableVersion) {
    return `Gate run "${summary.runId}" tableVersion mismatch`
  }
  const requiresAnswerBindings = row.task.startsWith("answer.")
  if (requiresAnswerBindings && (!input.expectedPromptSha256 || !input.expectedSchemaSha256)) {
    return `Gate run "${summary.runId}" missing required answer prompt/schema bindings`
  }
  if (input.expectedPromptSha256 && summary.promptSha256 !== input.expectedPromptSha256) {
    return `Gate run "${summary.runId}" promptSha256 mismatch`
  }
  if (input.expectedSchemaSha256 && summary.schemaSha256 !== input.expectedSchemaSha256) {
    return `Gate run "${summary.runId}" schemaSha256 mismatch`
  }
  return null
}

export function verifyAuthenticGateProof(input: VerifyGateProofInput): GateProofOutcome {
  const { row, summary } = input
  if (row.gate?.result !== "pass") {
    return { ok: false, reason: `Rule "${row.id}" is missing a passing gate record` }
  }
  if (FIXTURE_RUN_RE.test(row.gate.run)) {
    return { ok: false, reason: `Rule "${row.id}" references fixture approval "${row.gate.run}"` }
  }
  if (!summary) {
    return { ok: false, reason: `Rule "${row.id}" is missing run summary "${row.gate.run}"` }
  }
  const err = checkSummaryIdentity(row, summary, input.expectedModel) ?? checkSummaryHashes(row, summary, input)
  return err ? { ok: false, reason: err } : { ok: true }
}
