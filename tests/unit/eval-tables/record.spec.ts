import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  checkCommittedP2bRecordIfM1Closed,
  validateP2bRecord,
} from "../../../eval/tables/record"

function makeTableIds(count: number, prefix = "tbl"): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}-${String(i + 1).padStart(3, "0")}`)
}

function makeValidRecord(overrides?: Record<string, unknown>): Record<string, unknown> {
  const ids = makeTableIds(100)
  return {
    kind: "p2b",
    generatedAt: "2026-12-24T00:00:00.000Z",
    tableIds: ids,
    methods: {
      "poppler-grid-vlm": {
        tableIds: ids,
        totalCells: 1000,
        matchedCells: 860,
        cellExactMatchWithHeaderBindingPct: 86,
      },
      docling: {
        tableIds: ids,
        totalCells: 1000,
        matchedCells: 880,
        cellExactMatchWithHeaderBindingPct: 88,
      },
      "vlm-only": {
        tableIds: ids,
        totalCells: 1000,
        matchedCells: 790,
        cellExactMatchWithHeaderBindingPct: 79,
      },
    },
    pairedDoclingVsTs: {
      wins: 30,
      losses: 10,
      ties: 960,
      wilsonLowerBound: 0.4,
    },
    optionalContainer: true,
    verdict: "poppler-grid-vlm",
    ...overrides,
  }
}

describe("P2b record validator", () => {
  it("AC-98: a P2b record is accepted only with ≥ 100 annotated tables, per-method cell exact match with header binding, and a verdict equal to the P2b rule applied to its numbers", () => {
    expect(validateP2bRecord(makeValidRecord()).ok).toBe(true)

    const ids99 = makeTableIds(99)
    const ninetyNine = makeValidRecord({
      tableIds: ids99,
      methods: {
        "poppler-grid-vlm": {
          tableIds: ids99,
          totalCells: 990,
          matchedCells: 850,
          cellExactMatchWithHeaderBindingPct: (850 / 990) * 100,
        },
        docling: {
          tableIds: ids99,
          totalCells: 990,
          matchedCells: 860,
          cellExactMatchWithHeaderBindingPct: (860 / 990) * 100,
        },
        "vlm-only": {
          tableIds: ids99,
          totalCells: 990,
          matchedCells: 780,
          cellExactMatchWithHeaderBindingPct: (780 / 990) * 100,
        },
      },
    })
    expect(validateP2bRecord(ninetyNine).ok).toBe(false)

    const wrongVerdict = makeValidRecord({ verdict: "docling" })
    expect(validateP2bRecord(wrongVerdict).ok).toBe(false)

    const missingDocling = makeValidRecord()
    const methodsCopy = { ...(missingDocling.methods as Record<string, unknown>) }
    delete methodsCopy.docling
    missingDocling.methods = methodsCopy
    expect(validateP2bRecord(missingDocling).ok).toBe(false)

    const differingIds = makeValidRecord()
    const methodsDiff = { ...(differingIds.methods as Record<string, Record<string, unknown>>) }
    methodsDiff.docling = {
      ...methodsDiff.docling,
      tableIds: [...makeTableIds(99), "tbl-other-999"],
    }
    differingIds.methods = methodsDiff
    expect(validateP2bRecord(differingIds).ok).toBe(false)

    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p2b-"))
    try {
      writeFileSync(
        path.join(tmp, "criteria.milestones.json"),
        JSON.stringify({
          milestones: [{ id: "M1", closedAt: "2026-12-24T12:00:00.000Z" }],
        }),
        "utf8",
      )
      expect(checkCommittedP2bRecordIfM1Closed(tmp).ok).toBe(false)

      mkdirSync(path.join(tmp, "eval", "runs"), { recursive: true })
      writeFileSync(
        path.join(tmp, "eval", "runs", "p2b-2026-12-24.json"),
        JSON.stringify(makeValidRecord(), null, 2),
        "utf8",
      )
      expect(checkCommittedP2bRecordIfM1Closed(tmp).ok).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    const repoCheck = checkCommittedP2bRecordIfM1Closed(process.cwd())
    expect(repoCheck.ok).toBe(true)
  })
})
