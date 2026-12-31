// Registration lint for framing templates: static text may carry no claim (AC-66, B§4.1).
const COMPARATIVES = new Set([
  "higher", "lower", "greater", "larger", "smaller", "bigger", "more", "less", "fewer", "better", "worse",
  "above", "below", "than", "exceeded", "exceeds", "outpaced", "outperformed", "surpassed", "trailed", "lagged",
  "highest", "lowest", "largest", "smallest", "biggest", "sharpest", "steepest", "strongest", "weakest",
  "best", "worst", "most", "least", "record", "peak",
])
const TREND_STEMS = [
  "rose", "rise", "risen", "rising", "fell", "fall", "fallen", "falling", "increas", "decreas", "declin", "grew",
  "grow", "shrank", "shrink", "flat", "stable", "steady", "unchanged", "doubl", "tripl", "halv", "jump", "surg",
  "plung", "plummet", "drop", "climb", "slump", "soar", "tumbl", "rebound", "recover", "remain", "stay", "stayed",
  "accelerat", "slow", "trend", "spik", "dip", "gain", "contract", "expand",
]
const METRICS = new Set([
  "revenue", "revenues", "income", "profit", "profits", "earnings", "sales", "margin", "margins", "assets", "debt",
  "gdp", "inflation", "rate", "rates", "growth", "exports", "imports", "price", "prices", "yield", "yields",
  "spending", "deficit", "surplus", "unemployment", "employment", "output", "loans", "deposits", "capital", "costs",
])

export type TemplateLintRule = "digit" | "entity-metric" | "comparative" | "trend"
export interface TemplateLintViolation { readonly rule: TemplateLintRule; readonly token: string }

const words = (text: string) => text.match(/[\p{L}\p{N}_'-]+/gu) ?? []

function isTrendWord(w: string): boolean {
  return TREND_STEMS.some((stem) => w === stem || (stem.length >= 4 && w.startsWith(stem)))
}

// A capitalised word that does not start a sentence, followed within two words by a metric, reads as "Entity metric".
function entityMetricPairs(text: string): string[] {
  const found: string[] = []
  for (const sentence of text.split(/[.!?:]\s*/)) {
    const ws = words(sentence)
    ws.forEach((w, i) => {
      if (i === 0 || !/^\p{Lu}/u.test(w)) return
      const next = ws.slice(i + 1, i + 3).map((x) => x.toLowerCase())
      const metric = next.find((x) => METRICS.has(x))
      if (metric) found.push(`${w} ${metric}`)
    })
  }
  return found
}

/** Lints a template's static text, slots excluded. An empty list means the text may be registered. */
export function lintTemplateText(staticText: string): readonly TemplateLintViolation[] {
  const text = staticText.replace(/\{[a-z_]+\}/g, " ")
  const out: TemplateLintViolation[] = []
  const digit = /\p{N}/u.exec(text)
  if (digit) out.push({ rule: "digit", token: digit[0] })
  for (const raw of words(text)) {
    const w = raw.toLowerCase()
    if (COMPARATIVES.has(w)) out.push({ rule: "comparative", token: raw })
    else if (isTrendWord(w)) out.push({ rule: "trend", token: raw })
  }
  for (const pair of entityMetricPairs(text)) out.push({ rule: "entity-metric", token: pair })
  return out
}
