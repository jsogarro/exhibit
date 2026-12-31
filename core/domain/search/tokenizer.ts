export interface FtsTokenizerSpec {
  readonly name: string
  readonly tokenizer: string
}

export const LEGACY_FTS_TOKENIZER: FtsTokenizerSpec = {
  name: "unicode61",
  tokenizer: "unicode61",
}

export const SHIPPED_FTS_TOKENIZER: FtsTokenizerSpec = {
  name: "unicode61_number_symbols",
  tokenizer: "unicode61 tokenchars '%$€£¥()'",
}

const FTS5_TABLE_RE = /\bUSING\s+fts5\s*\(/i
const TOKENIZE_DOUBLE_QUOTED_RE = /\btokenize\s*=\s*"((?:[^"]|"")*)"/i
const TOKENIZE_SINGLE_QUOTED_RE = /\btokenize\s*=\s*'((?:[^']|'')*)'/i

export function formatFts5TokenizeClause(tokenizer: string): string {
  return `tokenize="${tokenizer.replaceAll('"', '""')}"`
}

export function extractFts5TokenizerFromSql(sql: string): string | null {
  if (!FTS5_TABLE_RE.test(sql)) return null
  const dq = TOKENIZE_DOUBLE_QUOTED_RE.exec(sql)
  if (dq) return dq[1].replaceAll('""', '"')
  const sq = TOKENIZE_SINGLE_QUOTED_RE.exec(sql)
  if (sq) return sq[1].replaceAll("''", "'")
  return LEGACY_FTS_TOKENIZER.tokenizer
}
