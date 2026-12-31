export interface PercentCueInput {
  readonly title?: string
  readonly caption?: string
  readonly headers?: string
  readonly axisLabels?: string
  readonly pageContext?: string
}

export interface PercentAugmentableDoc extends PercentCueInput {
  readonly cells?: string
  readonly text: string
}

const HEADER_OR_AXIS_PERCENT_RE = /\bpercent\b|\bper\s+cent\b|%/i
const GENERAL_PERCENT_CUE_RE = /\bpercent\b|\bper\s+cent\b|\(\s*%\s*\)|\bin\s+%/i
const BARE_PERCENT_NUMBER_RE =
  /(?<![$€£¥\p{L}\p{N}.,%])([+−–-]?\d{1,3}(?:\.\d+)?)(?![\p{L}\p{N}.,%])/gu
const MAX_PERCENT_VARIANTS = 250

export function hasPercentCue(input: PercentCueInput): boolean {
  if (input.headers && HEADER_OR_AXIS_PERCENT_RE.test(input.headers)) return true
  if (input.axisLabels && HEADER_OR_AXIS_PERCENT_RE.test(input.axisLabels)) return true
  if (input.title && GENERAL_PERCENT_CUE_RE.test(input.title)) return true
  if (input.caption && GENERAL_PERCENT_CUE_RE.test(input.caption)) return true
  if (input.pageContext && GENERAL_PERCENT_CUE_RE.test(input.pageContext)) return true
  return false
}

export function extractPercentVariants(text: string): readonly string[] {
  if (text.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of text.matchAll(BARE_PERCENT_NUMBER_RE)) {
    const normalized = match[1].replace(/[−–]/g, "-")
    const variant = `${normalized}%`
    if (!seen.has(variant)) {
      seen.add(variant)
      out.push(variant)
      if (out.length >= MAX_PERCENT_VARIANTS) break
    }
  }
  return out
}

export function appendPercentTokens(text: string): string {
  const variants = extractPercentVariants(text)
  return variants.length > 0 ? `${text} ${variants.join(" ")}` : text
}

export function augmentDocPercentFields<T extends PercentAugmentableDoc>(doc: T): T {
  if (
    !hasPercentCue({
      title: doc.title,
      caption: doc.caption,
      headers: doc.headers,
      axisLabels: doc.axisLabels,
      pageContext: doc.pageContext,
    })
  ) {
    return doc
  }
  return {
    ...doc,
    ...(doc.cells ? { cells: appendPercentTokens(doc.cells) } : {}),
    ...(doc.pageContext ? { pageContext: appendPercentTokens(doc.pageContext) } : {}),
    text: appendPercentTokens(doc.text),
  }
}
