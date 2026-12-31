import type { CanonicalBox, TextLayerCheck } from "../canonical/page.schema"
import { parseNumber, scaledValue } from "./numbers"
import type { PageWordBox } from "./stage1/tables"

const MAX_WORDS_PER_VALUE = 3

export function wordsInBox(words: readonly PageWordBox[], box: CanonicalBox): readonly PageWordBox[] {
  return words.filter((w) => {
    const cx = w.x + w.w / 2
    const cy = w.y + w.h / 2
    return cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h
  })
}

// Runs of 1..3 consecutive words on one text line, so "$ 3.2 bn" printed as three words still reads as one value.
function lineRuns(words: readonly PageWordBox[]): readonly string[] {
  const sorted = words.toSorted((a, b) => a.y - b.y || a.x - b.x)
  const runs: string[] = []
  for (let i = 0; i < sorted.length; i += 1) {
    let text = sorted[i].text
    runs.push(text)
    for (let j = i + 1; j < Math.min(sorted.length, i + MAX_WORDS_PER_VALUE); j += 1) {
      if (Math.abs(sorted[j].y - sorted[i].y) > sorted[i].h / 2) break
      text = `${text} ${sorted[j].text}`
      runs.push(text)
    }
  }
  return runs
}

const normalize = (s: string): string => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase()

// The printed value must appear inside the item's box, sign and scale included; the rest of the page never counts.
export function checkInBbox(printed: string, bbox: CanonicalBox, words: readonly PageWordBox[] | null): TextLayerCheck {
  if (words === null || words.length === 0) return "no_text_layer"
  const runs = lineRuns(wordsInBox(words, bbox))
  const target = scaledValue(parseNumber(printed))
  if (target === null) {
    const wanted = normalize(printed)
    return runs.some((r) => normalize(r).includes(wanted)) ? "match" : "mismatch"
  }
  return runs.some((r) => scaledValue(parseNumber(r)) === target) ? "match" : "mismatch"
}
