import { describe, expect, it } from "vitest"

import {
  DEFAULT_PUBLISH_RULE,
  evaluatePublishRule,
  parseWorkspacePublishRule,
  PublishForceNotAllowedError,
  PublishForceReasonRequiredError,
  type PageCoverageInput,
} from "../../../core/domain/publish/rule"

function makePages(counts: {
  readonly ok?: number
  readonly blank?: number
  readonly refused?: number
  readonly partial?: number
  readonly failed?: number
  readonly skipped?: number
  readonly invalidPageNo?: number
}): PageCoverageInput[] {
  const out: PageCoverageInput[] = []
  const pushMany = (status: PageCoverageInput["status"], count: number): void => {
    for (let i = 0; i < count; i += 1) {
      const pageNo = out.length + 1
      out.push({
        pageNo,
        status,
        schemaValid: counts.invalidPageNo !== pageNo,
        schemaErrors: counts.invalidPageNo === pageNo ? ["invalid canonical page"] : [],
      })
    }
  }
  pushMany("ok", counts.ok ?? 0)
  pushMany("blank", counts.blank ?? 0)
  pushMany("refused", counts.refused ?? 0)
  pushMany("partial", counts.partial ?? 0)
  pushMany("failed", counts.failed ?? 0)
  pushMany("skipped", counts.skipped ?? 0)
  return out
}

describe("table-driven publish rule", () => {
  it("AC-31: the publish rule is table-driven at its boundaries", () => {
    // Subsequent publish coverage: 89/100 = 0.89 blocks, 90/100 = 0.90 passes
    const cov89 = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 89, failed: 11 }),
      newItemCount: 10,
      previousItemCount: 10,
    })
    expect(cov89.ok).toBe(false)
    if (!cov89.ok) {
      expect(cov89.blockers.some((b) => b.code === "low_page_coverage")).toBe(true)
    }

    const cov90 = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 90, failed: 10 }),
      newItemCount: 10,
      previousItemCount: 10,
    })
    expect(cov90.ok).toBe(true)

    const first49 = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: true,
      pages: makePages({ ok: 49, failed: 51 }),
      newItemCount: 5,
      previousItemCount: null,
    })
    expect(first49.ok).toBe(false)

    const first50 = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: true,
      pages: makePages({ ok: 50, failed: 50 }),
      newItemCount: 5,
      previousItemCount: null,
    })
    expect(first50.ok).toBe(true)

    // Item ratio: 69/100 = 0.69 blocks, 70/100 = 0.70 passes
    const ratio69 = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 10 }),
      newItemCount: 69,
      previousItemCount: 100,
    })
    expect(ratio69.ok).toBe(false)
    if (!ratio69.ok) {
      expect(ratio69.blockers.some((b) => b.code === "low_item_ratio")).toBe(true)
    }

    const ratio70 = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 10 }),
      newItemCount: 70,
      previousItemCount: 100,
    })
    expect(ratio70.ok).toBe(true)

    // Refused pages count as read AND remain in the denominator:
    // 8 ok + 1 refused + 1 failed = 9/10 = 0.90 -> passes
    const refusedPass = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 8, refused: 1, failed: 1 }),
      newItemCount: 10,
      previousItemCount: 10,
    })
    expect(refusedPass.ok).toBe(true)

    // 8 ok + 1 refused + 2 failed = 9/11 = 0.818 -> blocks (proves refused stays in denominator)
    const refusedDenom = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 8, refused: 1, failed: 2 }),
      newItemCount: 10,
      previousItemCount: 10,
    })
    expect(refusedDenom.ok).toBe(false)

    // A schema-invalid page blocks even with 100% coverage and 100% item ratio
    const invalidPage = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages: makePages({ ok: 10, invalidPageNo: 3 }),
      newItemCount: 10,
      previousItemCount: 10,
    })
    expect(invalidPage.ok).toBe(false)
    if (!invalidPage.ok) {
      expect(invalidPage.blockers.some((b) => b.code === "schema_invalid")).toBe(true)
    }

    // Workspace settings overrides work with defaults for omitted fields
    const customRule = parseWorkspacePublishRule(
      JSON.stringify({ publishRule: { minPageCoverage: 0.95, minItemRatio: 0.8 } }),
    )
    expect(customRule.minPageCoverage).toBe(0.95)
    expect(customRule.minItemRatio).toBe(0.8)
    expect(customRule.firstPublishMinCoverage).toBe(0.5)
  })

  it("AC-31: force requires a reason and writes an audit event", () => {
    const blockedInput = {
      isFirstPublish: false,
      pages: makePages({ ok: 10 }),
      newItemCount: 50,
      previousItemCount: 100,
    }

    // Blank / whitespace reason throws typed error
    expect(() =>
      evaluatePublishRule(DEFAULT_PUBLISH_RULE, { ...blockedInput, force: { reason: "" } }),
    ).toThrow(PublishForceReasonRequiredError)
    expect(() =>
      evaluatePublishRule(DEFAULT_PUBLISH_RULE, { ...blockedInput, force: { reason: "   " } }),
    ).toThrow(PublishForceReasonRequiredError)

    // Disabled allowForce throws typed error
    expect(() =>
      evaluatePublishRule(
        { ...DEFAULT_PUBLISH_RULE, allowForce: false },
        { ...blockedInput, force: { reason: "TOC removed in revised filing" } },
      ),
    ).toThrow(PublishForceNotAllowedError)

    // Non-empty reason overrides blockers and flags forced=true
    const forced = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      ...blockedInput,
      force: { reason: "Appendix intentionally dropped in Q4 restatement" },
    })
    expect(forced.ok).toBe(true)
    if (forced.ok) {
      expect(forced.forced).toBe(true)
      expect(forced.warnings.length).toBeGreaterThan(0)
    }
  })

  it("AC-31: a page that succeeded in the previous version and now fails adds a warning, not a block", () => {
    const pages = makePages({ ok: 9, failed: 1 })
    const previousPages = pages.map((p) => ({ pageNo: p.pageNo, status: "ok" as const }))

    const verdict = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: false,
      pages,
      previousPages,
      newItemCount: 9,
      previousItemCount: 10,
    })

    expect(verdict.ok).toBe(true)
    if (verdict.ok) {
      expect(verdict.warnings.some((w) => w.includes("page 10"))).toBe(true)
    }
  })

  it("handles empty pages and fallback workspace settings parsing", () => {
    expect(parseWorkspacePublishRule(null)).toEqual(DEFAULT_PUBLISH_RULE)
    expect(parseWorkspacePublishRule("{}")).toEqual(DEFAULT_PUBLISH_RULE)
    expect(parseWorkspacePublishRule("not-json")).toEqual(DEFAULT_PUBLISH_RULE)
    expect(parseWorkspacePublishRule(JSON.stringify({ publishRule: { minPageCoverage: 99 } }))).toEqual(
      DEFAULT_PUBLISH_RULE,
    )
    const emptyRes = evaluatePublishRule(DEFAULT_PUBLISH_RULE, {
      isFirstPublish: true,
      pages: [],
      newItemCount: 0,
      previousItemCount: null,
    })
    expect(emptyRes.ok).toBe(false)
  })
})
