// §9.4 / D115: quotes (ASCII " ' `, U+201A, U+201E, Pi, Pf) and invisible or line-breaking characters (Cc, Cf, Zl, Zp).
const STRIP = /["'`\u201A\u201E\p{Pi}\p{Pf}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
export const QUESTION_PHRASE_MAX = 120
export const QUESTION_LEAD = "You asked:"

const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" })

export function sanitizeQuestionPhrase(question: string): string {
  return Array.from(GRAPHEMES.segment(question.replace(STRIP, "")), (s) => s.segment).slice(0, QUESTION_PHRASE_MAX).join("")
}

/** The phrase is quoted after the fixed lead, never stated; it carries no Ref. */
export function renderQuestionPhrase(question: string): string {
  return `${QUESTION_LEAD} "${sanitizeQuestionPhrase(question)}"`
}
