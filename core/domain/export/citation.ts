import type { Id } from "../ids"

export interface ItemCitationFields {
  readonly documentTitle: string
  readonly publisher: string | null
  readonly editionDate: string | null
  readonly pageNo: number
  readonly itemTitle: string
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly itemUrl: string
  readonly sourceLine: string | null
}

export interface ItemCitation {
  readonly text: string
  readonly fields: ItemCitationFields
}

function cleanInlineText(raw: string): string {
  let out = ""
  for (const ch of raw) {
    const code = ch.charCodeAt(0)
    out += code <= 0x1f || code === 0x7f ? " " : ch
  }
  return out.replace(/\s+/g, " ").trim()
}

export function buildItemCitation(fields: ItemCitationFields): ItemCitation {
  const itemTitle = cleanInlineText(fields.itemTitle) || fields.itemId
  const docTitle = cleanInlineText(fields.documentTitle)
  const publisher = fields.publisher ? cleanInlineText(fields.publisher) : null
  const editionDate = fields.editionDate ? cleanInlineText(fields.editionDate) : null
  const sourceLine = fields.sourceLine ? cleanInlineText(fields.sourceLine) : null

  const metaParts: string[] = []
  if (publisher) metaParts.push(publisher)
  if (editionDate) metaParts.push(editionDate)
  const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : ""
  const text = `${itemTitle} - ${docTitle}${metaSuffix}, p. ${String(fields.pageNo)} [${fields.itemUrl}]`

  return {
    text,
    fields: {
      ...fields,
      documentTitle: docTitle,
      publisher,
      editionDate,
      itemTitle,
      sourceLine,
    },
  }
}

function slugPart(raw: string, maxLen: number): string {
  const cleaned = cleanInlineText(raw)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  return cleaned.slice(0, maxLen)
}

export function buildCitationFilename(fields: ItemCitationFields, ext: string): string {
  const safeExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin"
  const parts: string[] = []
  const docSlug = slugPart(fields.documentTitle, 40)
  if (docSlug) parts.push(docSlug)
  if (fields.publisher) {
    const pubSlug = slugPart(fields.publisher, 30)
    if (pubSlug) parts.push(pubSlug)
  }
  if (fields.editionDate) {
    const dateSlug = slugPart(fields.editionDate, 20)
    if (dateSlug) parts.push(dateSlug)
  }
  parts.push(`p${String(fields.pageNo)}`)
  const itemSlug = slugPart(fields.itemTitle, 40)
  if (itemSlug) parts.push(itemSlug)

  const base = parts.length > 0 ? parts.join("__") : fields.itemId
  return `${base}.${safeExt}`
}
