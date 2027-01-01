export interface PageSpanOffsetRun {
  readonly normOffset: number
  readonly origOffset: number
  readonly normLength: number
  readonly origLength: number
}

export interface NormalizedPageText {
  readonly normalizedText: string
  readonly segments: readonly PageSpanOffsetRun[]
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0xa0
  )
}

function isStrippedCode(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x7f ||
    code === 0xad ||
    (code >= 0x200b && code <= 0x200d) ||
    code === 0x2060 ||
    code === 0xfeff
  )
}

function mergeSegment(prev: PageSpanOffsetRun | undefined, next: PageSpanOffsetRun): PageSpanOffsetRun | null {
  if (!prev) return null
  const isOneToOne = prev.normLength === prev.origLength && next.normLength === next.origLength
  const isAdjacent =
    prev.normOffset + prev.normLength === next.normOffset &&
    prev.origOffset + prev.origLength === next.origOffset
  if (!isOneToOne || !isAdjacent) return null
  return {
    normOffset: prev.normOffset,
    origOffset: prev.origOffset,
    normLength: prev.normLength + next.normLength,
    origLength: prev.origLength + next.origLength,
  }
}

function trimTrailingSpace(chars: string[], segments: PageSpanOffsetRun[]): void {
  if (chars.at(-1) !== " ") return
  chars.pop()
  const last = segments.pop()
  if (last && last.normLength > 1) {
    segments.push({
      ...last,
      normLength: last.normLength - 1,
      origLength: last.origLength - 1,
    })
  }
}

function scanWhitespaceEnd(rawText: string, start: number): number {
  let i = start
  while (i < rawText.length && isWhitespaceCode(rawText.charCodeAt(i))) i += 1
  return i
}

export function normalizePageTextWithMap(rawText: string): NormalizedPageText {
  const chars: string[] = []
  const segments: PageSpanOffsetRun[] = []
  let i = 0
  let normPos = 0

  const appendSeg = (next: PageSpanOffsetRun): void => {
    const merged = mergeSegment(segments.at(-1), next)
    if (merged) {
      segments.pop()
      segments.push(merged)
    } else {
      segments.push(next)
    }
  }

  while (i < rawText.length) {
    const code = rawText.charCodeAt(i)
    if (isWhitespaceCode(code)) {
      const wsEnd = scanWhitespaceEnd(rawText, i)
      if (normPos > 0) {
        chars.push(" ")
        appendSeg({ normOffset: normPos, origOffset: i, normLength: 1, origLength: wsEnd - i })
        normPos += 1
      }
      i = wsEnd
      continue
    }
    if (!isStrippedCode(code)) {
      chars.push(rawText[i])
      appendSeg({ normOffset: normPos, origOffset: i, normLength: 1, origLength: 1 })
      normPos += 1
    }
    i += 1
  }

  trimTrailingSpace(chars, segments)
  return { normalizedText: chars.join(""), segments }
}

export function sliceOffsetMap(
  segments: readonly PageSpanOffsetRun[],
  range: { readonly normStart: number; readonly normEnd: number },
): readonly PageSpanOffsetRun[] {
  const out: PageSpanOffsetRun[] = []
  for (const seg of segments) {
    const segEnd = seg.normOffset + seg.normLength
    if (segEnd <= range.normStart) continue
    if (seg.normOffset >= range.normEnd) break
    const clippedStart = Math.max(seg.normOffset, range.normStart)
    const clippedNormLen = Math.min(segEnd, range.normEnd) - clippedStart
    const isOneToOne = seg.normLength === seg.origLength
    out.push({
      normOffset: clippedStart,
      origOffset: isOneToOne ? seg.origOffset + (clippedStart - seg.normOffset) : seg.origOffset,
      normLength: clippedNormLen,
      origLength: isOneToOne ? clippedNormLen : seg.origLength,
    })
  }
  return out
}

function resolveStartInSeg(seg: PageSpanOffsetRun, normStart: number): number {
  return seg.normLength === seg.origLength
    ? seg.origOffset + (normStart - seg.normOffset)
    : seg.origOffset
}

function resolveEndInSeg(seg: PageSpanOffsetRun, normEnd: number): number {
  return seg.normLength === seg.origLength
    ? seg.origOffset + (normEnd - seg.normOffset)
    : seg.origOffset + seg.origLength
}

export function mapNormalizedRangeToOriginal(
  offsetMap: readonly PageSpanOffsetRun[],
  range: { readonly normStart: number; readonly normEnd: number },
): { readonly origStart: number; readonly origEnd: number } | null {
  if (range.normStart < 0 || range.normEnd <= range.normStart || offsetMap.length === 0) return null
  let origStart: number | null = null
  let origEnd: number | null = null
  const lastIdx = range.normEnd - 1

  for (const seg of offsetMap) {
    const segEnd = seg.normOffset + seg.normLength
    if (origStart === null && range.normStart >= seg.normOffset && range.normStart < segEnd) {
      origStart = resolveStartInSeg(seg, range.normStart)
    }
    if (lastIdx >= seg.normOffset && lastIdx < segEnd) {
      origEnd = resolveEndInSeg(seg, range.normEnd)
      break
    }
  }
  return origStart === null || origEnd === null ? null : { origStart, origEnd }
}
