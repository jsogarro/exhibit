import type { DocumentSummary } from "../documents/api"

export function formatUtcDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date)
}

export function formatDocumentMetadata(doc: DocumentSummary): string | null {
  const parts = [doc.publisherName, doc.seriesName, doc.editionLabel ?? doc.editionPeriod].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  )
  return parts.length > 0 ? parts.join(" · ") : null
}

export function formatItemCount(count: number): string {
  return count === 1 ? "1 chart or table" : `${String(count)} charts & tables`
}

export function formatActiveDocumentsCount(count: number): string {
  return count === 1 ? "1 active document" : `${String(count)} active documents`
}

export function formatTrashCount(count: number): string {
  return `${String(count)} in trash`
}
