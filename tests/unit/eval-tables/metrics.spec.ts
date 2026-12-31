import { describe, expect, it } from "vitest"

import { runTableHarness } from "../../../eval/tables/harness"
import {
  createDoclingMethod,
  createPopplerGridVlmMethod,
  createVlmOnlyTableMethod,
  type TableModelCaller,
} from "../../../eval/tables/methods"
import {
  evaluateTableMethods,
  type GoldTable,
  type PredictedTable,
} from "../../../eval/tables/metrics"

const GOLD_TABLE: GoldTable = {
  tableId: "tbl-001",
  cells: [
    {
      rowIndex: 0,
      colIndex: 0,
      value: 120.5,
      rowHeaders: ["Revenue"],
      colHeaders: ["2023"],
      unit: "$bn",
    },
    {
      rowIndex: 0,
      colIndex: 1,
      value: 135.0,
      rowHeaders: ["Revenue"],
      colHeaders: ["2024"],
      unit: "$bn",
    },
  ],
}

describe("eval/tables cell exact match with header binding", () => {
  it("AC-98: cell-level exact match with header binding is reported per method", () => {
    const tsPred: PredictedTable = {
      tableId: "tbl-001",
      cells: [
        {
          rowIndex: 0,
          colIndex: 0,
          value: 120.5,
          rowHeaders: ["Revenue"],
          colHeaders: ["2023"],
          unit: "$bn",
        },
        {
          rowIndex: 0,
          colIndex: 1,
          value: 135.0,
          rowHeaders: ["Revenue"],
          colHeaders: ["2023"],
          unit: "$bn",
        },
      ],
    }

    const doclingPred: PredictedTable = {
      tableId: "tbl-001",
      cells: GOLD_TABLE.cells,
    }

    const vlmPred: PredictedTable = {
      tableId: "tbl-001",
      cells: [
        {
          rowIndex: 0,
          colIndex: 0,
          value: 120.5,
          rowHeaders: ["Costs"],
          colHeaders: ["2023"],
          unit: "$bn",
        },
        {
          rowIndex: 0,
          colIndex: 1,
          value: 999,
          rowHeaders: ["Revenue"],
          colHeaders: ["2024"],
          unit: "$bn",
        },
      ],
    }

    const summary = evaluateTableMethods([GOLD_TABLE], {
      "poppler-grid-vlm": [tsPred],
      docling: [doclingPred],
      "vlm-only": [vlmPred],
    })

    expect(summary.byMethod["poppler-grid-vlm"].matchedCells).toBe(1)
    expect(summary.byMethod["poppler-grid-vlm"].totalCells).toBe(2)
    expect(summary.byMethod["poppler-grid-vlm"].exactMatchPct).toBeCloseTo(50, 6)

    expect(summary.byMethod.docling.matchedCells).toBe(2)
    expect(summary.byMethod.docling.exactMatchPct).toBeCloseTo(100, 6)

    expect(summary.byMethod["vlm-only"].matchedCells).toBe(0)
    expect(summary.byMethod["vlm-only"].exactMatchPct).toBeCloseTo(0, 6)
  })

  it("runs all three table adapters and skips Docling only when allowed on unit fixtures", async () => {
    const caller: TableModelCaller = {
      call(req) {
        return Promise.resolve({
          content: { cells: req.method === "poppler-grid-vlm" ? GOLD_TABLE.cells : [] },
          costUsd: 0.002,
          latencyMs: 50,
        })
      },
    }
    const methods = {
      "poppler-grid-vlm": createPopplerGridVlmMethod(caller),
      docling: createDoclingMethod(undefined),
      "vlm-only": createVlmOnlyTableMethod(caller),
    }

    await expect(
      runTableHarness({
        gold: [GOLD_TABLE],
        inputs: [{ tableId: GOLD_TABLE.tableId, cropDescription: "tbl" }],
        methods,
        allowOptionalSkip: false,
      }),
    ).rejects.toThrow(/unavailable/)

    const unitRun = await runTableHarness({
      gold: [GOLD_TABLE],
      inputs: [{ tableId: GOLD_TABLE.tableId, cropDescription: "tbl" }],
      methods,
      allowOptionalSkip: true,
    })
    expect(unitRun.skippedMethods).toEqual(["docling"])
    expect(unitRun.summary.byMethod["poppler-grid-vlm"].exactMatchPct).toBeCloseTo(100, 6)
    expect(unitRun.decision.selected).toBe("poppler-grid-vlm")
  })
})
