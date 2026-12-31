const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const
const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])(?:-\d{2})?$/

// Parsed by hand: `new Date("2025-11-01")` is UTC midnight and reads as Oct in a UTC-minus zone.
export function formatEdition(period: string | null | undefined): string | null {
  const match = period ? PERIOD.exec(period) : null
  return match ? `${MONTHS[Number(match[2]) - 1]} ${match[1]}` : null
}

export interface CaptionSource {
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionPeriod: string | null
  readonly documentTitle: string
}

function reportLabel(source: CaptionSource): { readonly label: string; readonly edition: string | null } {
  const edition = formatEdition(source.editionPeriod)
  if (source.publisherName && source.seriesName && edition) {
    return { label: `${source.publisherName} ${source.seriesName}`, edition }
  }
  return { label: source.documentTitle, edition: null }
}

export function cardCaption(source: CaptionSource & { readonly pageNo: number }): string {
  const { label, edition } = reportLabel(source)
  return edition ? `${label} · ${edition} · p. ${String(source.pageNo)}` : `${label} · p. ${String(source.pageNo)}`
}

export function cardAltText(source: CaptionSource & { readonly pageNo: number; readonly title: string; readonly kind: "chart" | "table" }): string {
  const { label, edition } = reportLabel(source)
  const report = edition ? `${label} ${edition}` : label
  return `${source.title}, ${source.kind}, ${report}, page ${String(source.pageNo)}`
}

export function groupHeading(source: CaptionSource & { readonly count: number; readonly kindWord: "chart" | "table" | "item" }): string {
  const { label, edition } = reportLabel(source)
  const noun = `${String(source.count)} ${source.kindWord}${source.count === 1 ? "" : "s"}`
  return edition ? `${label} · ${edition} · ${noun}` : `${label} · ${noun}`
}
