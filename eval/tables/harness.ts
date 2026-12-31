import { evaluateTableMethods, type GoldTable, type PredictedTable, type TableEvalSummary } from "./metrics"
import type { TableExtractionInput, TableMethod } from "./methods"
import { decideP2bMethod, type P2bDecision, type TableMethodId } from "./rule"

export interface TableHarnessOptions {
  readonly gold: readonly GoldTable[]
  readonly inputs: readonly TableExtractionInput[]
  readonly methods: Readonly<Record<TableMethodId, TableMethod>>
  readonly allowOptionalSkip?: boolean
  readonly optionalContainer?: boolean
}

export interface TableHarnessResult {
  readonly skippedMethods: readonly TableMethodId[]
  readonly summary: TableEvalSummary
  readonly decision: P2bDecision
}

async function runSingleMethod(
  method: TableMethod,
  inputs: readonly TableExtractionInput[],
  allowOptionalSkip: boolean,
): Promise<{ readonly predictions: PredictedTable[]; readonly skipped: boolean }> {
  const available = await method.isAvailable()
  if (!available) {
    if (method.id === "docling" && allowOptionalSkip) {
      return { predictions: [], skipped: true }
    }
    throw new Error(`Table extraction method "${method.id}" is unavailable`)
  }

  const predictions: PredictedTable[] = []
  for (const input of inputs) {
    const res = await method.extract(input)
    if (res.status === "ok") {
      predictions.push(res.table)
    } else if (res.status === "skipped" && allowOptionalSkip) {
      return { predictions: [], skipped: true }
    } else {
      predictions.push({ tableId: input.tableId, cells: [] })
    }
  }
  return { predictions, skipped: false }
}

export async function runTableHarness(options: TableHarnessOptions): Promise<TableHarnessResult> {
  const allowSkip = options.allowOptionalSkip ?? false
  const skippedMethods: TableMethodId[] = []

  const tsRun = await runSingleMethod(options.methods["poppler-grid-vlm"], options.inputs, allowSkip)
  const doclingRun = await runSingleMethod(options.methods.docling, options.inputs, allowSkip)
  const vlmRun = await runSingleMethod(options.methods["vlm-only"], options.inputs, allowSkip)

  if (doclingRun.skipped) {
    skippedMethods.push("docling")
  }

  const summary = evaluateTableMethods(options.gold, {
    "poppler-grid-vlm": tsRun.predictions,
    docling: doclingRun.predictions,
    "vlm-only": vlmRun.predictions,
  })

  const decision = decideP2bMethod({
    tsAccuracyPct: summary.byMethod["poppler-grid-vlm"].exactMatchPct,
    doclingAccuracyPct: summary.byMethod.docling.exactMatchPct,
    wilsonLowerBound: summary.pairedDoclingVsTs.wilsonLowerBound,
    optionalContainer: options.optionalContainer ?? !doclingRun.skipped,
  })

  return { skippedMethods, summary, decision }
}
