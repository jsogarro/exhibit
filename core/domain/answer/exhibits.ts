export type ExhibitKind = "chart" | "table"

export interface ExhibitBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface ExhibitActions {
  readonly canOpenSource: boolean
  readonly canCopyImage: boolean
  readonly canDownloadCrop: boolean
  readonly canOpenPdf: boolean
}

export interface ExhibitCard {
  readonly itemId: string
  readonly itemVersionId: string
  readonly documentId: string
  readonly documentVersionId: string
  readonly kind: ExhibitKind
  readonly title: string
  readonly caption: string | null
  readonly documentTitle: string
  readonly publisher: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly bbox: ExhibitBox | null
  readonly contentRevision: string
  readonly cropSha256: string | null
  readonly cropUrl: string
  readonly copyPngUrl: string
  readonly citationUrl: string
  readonly sourceUrl: string
  readonly pageUrl: string
  readonly pdfUrl: string
  readonly citationText: string
  readonly actions: ExhibitActions
  readonly inTrash?: true
}

export interface ExhibitCoverage {
  readonly requestedTypes: readonly ExhibitKind[]
  readonly foundTypes: readonly ExhibitKind[]
  readonly missingTypes: readonly ExhibitKind[]
  readonly droppedCount: number
}

const CHART_WORD_RE = /\b(?:charts?|graphs?|plots?|figures?)\b/i
const TABLE_WORD_RE = /\b(?:tables?|schedules?)\b/i

export function detectRequestedExhibitTypes(
  question: string,
  draftRequested?: readonly ExhibitKind[],
): readonly ExhibitKind[] {
  const found = new Set<ExhibitKind>(draftRequested ?? [])
  if (CHART_WORD_RE.test(question)) found.add("chart")
  if (TABLE_WORD_RE.test(question)) found.add("table")
  const ordered: ExhibitKind[] = []
  if (found.has("chart")) ordered.push("chart")
  if (found.has("table")) ordered.push("table")
  return ordered
}
