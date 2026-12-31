export type FtsOperator = "AND" | "OR"

const WORD_OR_NUMBER_RE = /[\p{L}\p{N}]/u

export function stripControlChars(input: string): string {
  let out = ""
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    out += code <= 0x1f || code === 0x7f ? " " : input[i]
  }
  return out
}

export function tokenizeFtsInput(q: string): readonly string[] {
  return stripControlChars(q)
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll('"', ""))
    .filter((token) => WORD_OR_NUMBER_RE.test(token))
}

export function ftsQuery(q: string, operator: FtsOperator = "AND"): string | null {
  const tokens = tokenizeFtsInput(q).map((token) => `"${token}"`)
  return tokens.length > 0 ? tokens.join(` ${operator} `) : null
}

export function buildFtsFallbackQueries(q: string): {
  readonly primary: string | null
  readonly fallback: string | null
  readonly tokenCount: number
} {
  const rawTokens = tokenizeFtsInput(q)
  if (rawTokens.length === 0) {
    return { primary: null, fallback: null, tokenCount: 0 }
  }
  const quoted = rawTokens.map((t) => `"${t}"`)
  return {
    primary: quoted.join(" AND "),
    fallback: quoted.length > 1 ? quoted.join(" OR ") : null,
    tokenCount: rawTokens.length,
  }
}
