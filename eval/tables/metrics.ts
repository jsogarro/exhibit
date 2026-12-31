import { pairedDiffWilsonLowerBound, type StatInterval, wilsonInterval } from "../stats"
import type { TableMethodId } from "./rule"

export interface TableCell {
  readonly rowIndex: number
  readonly colIndex: number
  readonly value: string | number | null
  readonly rowHeaders: readonly string[]
  readonly colHeaders: readonly string[]
  readonly unit?: string | null
  readonly sign?: 1 | -1
}

export interface GoldTable {
  readonly tableId: string
  readonly cells: readonly TableCell[]
}

export interface PredictedTable {
  readonly tableId: string
  readonly cells: readonly TableCell[]
}

export interface TableMethodScore {
  readonly method: TableMethodId
  readonly tableIds: readonly string[]
  readonly totalCells: number
  readonly matchedCells: number
  readonly exactMatchPct: number
  readonly wilsonInterval: StatInterval
}

export interface PairedTableComparison {
  readonly wins: number
  readonly losses: number
  readonly ties: number
  readonly totalCells: number
  readonly wilsonLowerBound: number
}

export interface TableEvalSummary {
  readonly byMethod: Readonly<Record<TableMethodId, TableMethodScore>>
  readonly pairedDoclingVsTs: PairedTableComparison
}

function normText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase()
}

function normHeaders(headers: readonly string[]): readonly string[] {
  return headers.map(normText)
}

function headersEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  const na = normHeaders(a)
  const nb = normHeaders(b)
  for (let i = 0; i < na.length; i += 1) {
    if (na[i] !== nb[i]) {
      return false
    }
  }
  return true
}

function valuesEqual(a: string | number | null, b: string | number | null): boolean {
  if (a === null || b === null) {
    return a === b
  }
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= 1e-9
  }
  return normText(String(a)) === normText(String(b))
}

function cellKey(cell: Pick<TableCell, "rowIndex" | "colIndex">): string {
  return `${String(cell.rowIndex)}:${String(cell.colIndex)}`
}

export function cellMatchesWithHeaderBinding(gold: TableCell, pred: TableCell): boolean {
  if (!valuesEqual(gold.value, pred.value)) {
    return false
  }
  if (!headersEqual(gold.rowHeaders, pred.rowHeaders)) {
    return false
  }
  if (!headersEqual(gold.colHeaders, pred.colHeaders)) {
    return false
  }
  if (gold.unit !== undefined && normText(gold.unit ?? "") !== normText(pred.unit ?? "")) {
    return false
  }
  if (gold.sign !== undefined && gold.sign !== pred.sign) {
    return false
  }
  return true
}

function scoreCells(
  goldTables: readonly GoldTable[],
  predictions: readonly PredictedTable[],
): { readonly matches: readonly boolean[]; readonly tableIds: readonly string[] } {
  const predByTable = new Map(predictions.map((t) => [t.tableId, t]))
  const matches: boolean[] = []
  const tableIds: string[] = []

  for (const gold of goldTables) {
    tableIds.push(gold.tableId)
    const pred = predByTable.get(gold.tableId)
    const predByCell = new Map((pred?.cells ?? []).map((c) => [cellKey(c), c]))
    for (const gc of gold.cells) {
      const pc = predByCell.get(cellKey(gc))
      matches.push(pc !== undefined && cellMatchesWithHeaderBinding(gc, pc))
    }
  }
  return { matches, tableIds }
}

function buildMethodScore(
  method: TableMethodId,
  scored: { readonly matches: readonly boolean[]; readonly tableIds: readonly string[] },
): TableMethodScore {
  const totalCells = scored.matches.length
  const matchedCells = scored.matches.filter(Boolean).length
  const exactMatchPct = totalCells > 0 ? (matchedCells / totalCells) * 100 : 0
  return {
    method,
    tableIds: scored.tableIds,
    totalCells,
    matchedCells,
    exactMatchPct,
    wilsonInterval: wilsonInterval(matchedCells, totalCells),
  }
}

export function evaluateTableMethods(
  goldTables: readonly GoldTable[],
  predictionsByMethod: Readonly<Record<TableMethodId, readonly PredictedTable[]>>,
): TableEvalSummary {
  const tsScored = scoreCells(goldTables, predictionsByMethod["poppler-grid-vlm"])
  const doclingScored = scoreCells(goldTables, predictionsByMethod.docling)
  const vlmScored = scoreCells(goldTables, predictionsByMethod["vlm-only"])

  let wins = 0
  let losses = 0
  let ties = 0
  for (let i = 0; i < tsScored.matches.length; i += 1) {
    const d = doclingScored.matches[i]
    const t = tsScored.matches[i]
    if (d && !t) {
      wins += 1
    } else if (!d && t) {
      losses += 1
    } else {
      ties += 1
    }
  }

  const totalCells = tsScored.matches.length
  return {
    byMethod: {
      "poppler-grid-vlm": buildMethodScore("poppler-grid-vlm", tsScored),
      docling: buildMethodScore("docling", doclingScored),
      "vlm-only": buildMethodScore("vlm-only", vlmScored),
    },
    pairedDoclingVsTs: {
      wins,
      losses,
      ties,
      totalCells,
      wilsonLowerBound: pairedDiffWilsonLowerBound(wins, losses, totalCells),
    },
  }
}
