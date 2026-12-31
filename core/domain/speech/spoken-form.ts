import { QUESTION_LEAD } from "../answer/question-phrase"
import type { ReleasedSentence } from "../answer/release"

const quarters = ["first", "second", "third", "fourth"]
const currencies: Record<string, string> = { $: "dollars", "€": "euros", "£": "pounds", "¥": "yen" }

export function expandUnits(text: string): string {
  return text
    .replace(/\bQ([1-4])\b/g, (_, n: string) => quarters[Number(n) - 1] + " quarter")
    .replace(/(\d)\s*%/g, "$1 percent")
    .replace(/(\d)\s*bps?\b/gi, "$1 basis points")
    .replace(
      /([$€£¥])(\d[\d,]*(?:\.\d+)?(?: (?:thousand|million|billion|trillion))?)/g,
      (_, unit: string, amount: string) => amount + " " + currencies[unit],
    )
}

export function spokenSentence(sentence: ReleasedSentence, sources: readonly string[]): string {
  if (!sentence.text || sentence.inTrash) return ""
  const quote = /^You asked: "(.*)"$/u.exec(sentence.text)
  if (quote && sentence.refs.length === 0) return QUESTION_LEAD.slice(0, -1) + " " + quote[1]
  let text = expandUnits(sentence.text)
  if (sentence.estimated) {
    if (!text.includes("about ")) text = text.replace(/(: |^)([^:]+$)/u, "$1about $2")
    text = text.replace(/\.$/, "") + ", estimated from the chart."
  }
  return [text, ...new Set(sources.map((source) => "Source: " + source + "."))].join(" ")
}
