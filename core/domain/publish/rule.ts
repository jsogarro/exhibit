import { z } from "zod"

import type { PageStatus } from "../canonical/page.schema"

export interface PublishRule {
  readonly minPageCoverage: number
  readonly firstPublishMinCoverage: number
  readonly minItemRatio: number
  readonly requireSchemaValid: true
  readonly allowForce: boolean
}

export const DEFAULT_PUBLISH_RULE: PublishRule = {
  minPageCoverage: 0.9,
  firstPublishMinCoverage: 0.5,
  minItemRatio: 0.7,
  requireSchemaValid: true,
  allowForce: true,
}

export type PublishBlockerCode = "low_page_coverage" | "low_item_ratio" | "schema_invalid"

export interface PublishBlocker {
  readonly code: PublishBlockerCode
  readonly message: string
  readonly pageNo?: number
  readonly detail?: Readonly<Record<string, unknown>>
}

export type PublishVerdict =
  | { readonly ok: true; readonly warnings: readonly string[]; readonly forced: boolean }
  | { readonly ok: false; readonly blockers: readonly PublishBlocker[]; readonly warnings: readonly string[] }

export interface PageCoverageInput {
  readonly pageNo: number
  readonly status: PageStatus
  readonly schemaValid: boolean
  readonly schemaErrors?: readonly string[]
}

export interface PublishForceOption {
  readonly reason: string
}

export interface PublishRuleInput {
  readonly isFirstPublish: boolean
  readonly pages: readonly PageCoverageInput[]
  readonly previousPages?: readonly { readonly pageNo: number; readonly status: PageStatus }[]
  readonly newItemCount: number
  readonly previousItemCount: number | null
  readonly force?: PublishForceOption | null
}

export class PublishForceReasonRequiredError extends Error {
  readonly code = "force_reason_required"

  constructor() {
    super("Force publish requires a non-empty reason")
    this.name = "PublishForceReasonRequiredError"
  }
}

export class PublishForceNotAllowedError extends Error {
  readonly code = "force_not_allowed"

  constructor() {
    super("Workspace publish rule disallows force override")
    this.name = "PublishForceNotAllowedError"
  }
}

const WorkspacePublishRuleOverrideSchema = z
  .object({
    minPageCoverage: z.number().min(0).max(1).optional(),
    firstPublishMinCoverage: z.number().min(0).max(1).optional(),
    minItemRatio: z.number().min(0).max(1).optional(),
    allowForce: z.boolean().optional(),
  })
  .partial()

const READ_PAGE_STATUSES: ReadonlySet<PageStatus> = new Set([
  "ok",
  "blank",
  "refused",
  "partial",
])

const PREVIOUS_SUCCEEDED_STATUSES: ReadonlySet<PageStatus> = new Set(["ok", "blank"])

export function parseWorkspacePublishRule(settingsJson: string | null | undefined): PublishRule {
  if (!settingsJson) return DEFAULT_PUBLISH_RULE
  try {
    const parsed: unknown = JSON.parse(settingsJson)
    if (typeof parsed !== "object" || parsed === null || !("publishRule" in parsed)) {
      return DEFAULT_PUBLISH_RULE
    }
    const override = WorkspacePublishRuleOverrideSchema.safeParse(
      (parsed as { readonly publishRule?: unknown }).publishRule,
    )
    if (!override.success) return DEFAULT_PUBLISH_RULE
    return {
      minPageCoverage: override.data.minPageCoverage ?? DEFAULT_PUBLISH_RULE.minPageCoverage,
      firstPublishMinCoverage:
        override.data.firstPublishMinCoverage ?? DEFAULT_PUBLISH_RULE.firstPublishMinCoverage,
      minItemRatio: override.data.minItemRatio ?? DEFAULT_PUBLISH_RULE.minItemRatio,
      requireSchemaValid: true,
      allowForce: override.data.allowForce ?? DEFAULT_PUBLISH_RULE.allowForce,
    }
  } catch {
    return DEFAULT_PUBLISH_RULE
  }
}

function collectRegressionWarnings(
  pages: readonly PageCoverageInput[],
  previousPages: readonly { readonly pageNo: number; readonly status: PageStatus }[] | undefined,
): string[] {
  if (!previousPages || previousPages.length === 0) return []
  const prevByNo = new Map(previousPages.map((p) => [p.pageNo, p.status]))
  const warnings: string[] = []
  for (const page of pages) {
    const prev = prevByNo.get(page.pageNo)
    if (prev && PREVIOUS_SUCCEEDED_STATUSES.has(prev) && page.status === "failed") {
      warnings.push(`page ${String(page.pageNo)} succeeded in previous version and failed in this version`)
    }
  }
  return warnings
}

function checkCoverageBlocker(rule: PublishRule, input: PublishRuleInput): PublishBlocker | null {
  // Refused pages count as read and remain in the total page denominator (A§6.2, AC-31).
  const totalPages = input.pages.length
  const readPages = input.pages.filter((p) => READ_PAGE_STATUSES.has(p.status)).length
  const coverage = totalPages === 0 ? 0 : readPages / totalPages
  const minCoverage = input.isFirstPublish ? rule.firstPublishMinCoverage : rule.minPageCoverage
  if (!(coverage >= minCoverage)) {
    return {
      code: "low_page_coverage",
      message: `page coverage ${coverage.toFixed(4)} is below threshold ${String(minCoverage)}`,
      detail: { coverage, threshold: minCoverage, readPages, totalPages },
    }
  }
  return null
}

function checkItemRatioBlocker(rule: PublishRule, input: PublishRuleInput): PublishBlocker | null {
  if (input.isFirstPublish || input.previousItemCount === null || input.previousItemCount <= 0) {
    return null
  }
  const itemRatio = input.newItemCount / input.previousItemCount
  if (!(itemRatio >= rule.minItemRatio)) {
    return {
      code: "low_item_ratio",
      message: `item ratio ${itemRatio.toFixed(4)} is below threshold ${String(rule.minItemRatio)}`,
      detail: {
        itemRatio,
        threshold: rule.minItemRatio,
        newItemCount: input.newItemCount,
        previousItemCount: input.previousItemCount,
      },
    }
  }
  return null
}

function collectSchemaBlockers(pages: readonly PageCoverageInput[]): PublishBlocker[] {
  const out: PublishBlocker[] = []
  for (const page of pages) {
    if (!page.schemaValid) {
      out.push({
        code: "schema_invalid",
        pageNo: page.pageNo,
        message: `page ${String(page.pageNo)} failed canonical schema validation`,
        detail: { errors: page.schemaErrors ?? [] },
      })
    }
  }
  return out
}

function resolveForcedVerdict(params: {
  readonly rule: PublishRule
  readonly force: PublishForceOption
  readonly blockers: readonly PublishBlocker[]
  readonly warnings: string[]
}): PublishVerdict {
  const { rule, force, blockers, warnings } = params
  if (!rule.allowForce) throw new PublishForceNotAllowedError()
  const trimmedReason = force.reason.trim()
  if (trimmedReason.length === 0) throw new PublishForceReasonRequiredError()
  if (blockers.length > 0) {
    warnings.push(`forced publish over blockers (${blockers.map((b) => b.code).join(", ")}): ${trimmedReason}`)
  }
  return { ok: true, warnings, forced: true }
}

export function evaluatePublishRule(rule: PublishRule, input: PublishRuleInput): PublishVerdict {
  const warnings = collectRegressionWarnings(input.pages, input.previousPages)
  const blockers: PublishBlocker[] = []
  const covBlocker = checkCoverageBlocker(rule, input)
  if (covBlocker) blockers.push(covBlocker)
  const ratioBlocker = checkItemRatioBlocker(rule, input)
  if (ratioBlocker) blockers.push(ratioBlocker)
  blockers.push(...collectSchemaBlockers(input.pages))

  if (input.force) {
    return resolveForcedVerdict({ rule, force: input.force, blockers, warnings })
  }
  return blockers.length > 0 ? { ok: false, blockers, warnings } : { ok: true, warnings, forced: false }
}
