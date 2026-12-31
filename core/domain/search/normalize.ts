import { z } from "zod"

import { stripControlChars } from "./fts-query"

export const AliasTableSchema = z
  .object({
    schemaVersion: z.literal("cs.aliases/1"),
    aliases: z.record(z.string().min(1), z.string().min(1)),
  })
  .strict()

export type AliasTable = z.infer<typeof AliasTableSchema>

export interface NormalizedQuery {
  readonly raw: string
  readonly normalized: string
  readonly expanded: string
  readonly tokens: readonly string[]
  readonly numbers: readonly string[]
  readonly units: readonly string[]
  readonly years: readonly string[]
  readonly entities: readonly string[]
  readonly appliedAliases: readonly { readonly alias: string; readonly expansion: string }[]
  readonly isParaphraseShaped: boolean
}

const YEAR_RE = /\b(?:19|20)\d{2}\b/g
const NUMBER_TOKEN_RE = /(?:\(?[$€£¥]?\s*\d[\d,]*(?:\.\d+)?\)?(?:%|bp|bps|bn|mn|tn|m|k|b)?)/gi
const UNIT_SUFFIX_RE = /(%|bps|bp|bn|mn|tn|usd|eur|gbp|jpy)\b|(%)/gi
const ENTITY_PHRASE_RE = /\b[A-Z][A-Za-z0-9&-]{1,}(?:\s+[A-Z][A-Za-z0-9&-]{1,})*\b/g

function uniqueMatches(input: string, regex: RegExp): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const m of input.matchAll(regex)) {
    const val = m[0].trim()
    if (val.length > 0 && !seen.has(val)) {
      seen.add(val)
      out.push(val)
    }
  }
  return out
}

function buildNormalizedAliasMap(
  aliases?: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>()
  if (!aliases) return map
  for (const [key, value] of Object.entries(aliases)) {
    map.set(key.trim().toLowerCase(), value.trim())
  }
  return map
}

export function normalizeQuery(
  raw: string,
  aliases?: Readonly<Record<string, string>>,
): NormalizedQuery {
  const cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim()
  const rawTokens = cleaned.length > 0 ? cleaned.split(" ") : []
  const aliasMap = buildNormalizedAliasMap(aliases)

  const appliedAliases: { readonly alias: string; readonly expansion: string }[] = []
  const expandedParts: string[] = []
  const seenAliases = new Set<string>()

  for (const token of rawTokens) {
    const lower = token.toLowerCase()
    const expansion = aliasMap.get(lower)
    if (expansion) {
      expandedParts.push(expansion)
      if (!seenAliases.has(lower)) {
        seenAliases.add(lower)
        appliedAliases.push({ alias: lower, expansion })
      }
    } else {
      expandedParts.push(token)
    }
  }

  const expanded = expandedParts.join(" ")
  const years = uniqueMatches(cleaned, YEAR_RE)
  const yearSet = new Set(years)
  const numbers = uniqueMatches(cleaned, NUMBER_TOKEN_RE).filter((n) => !yearSet.has(n))
  const units = uniqueMatches(cleaned, UNIT_SUFFIX_RE).map((u) => u.toLowerCase())
  const entities = uniqueMatches(expanded, ENTITY_PHRASE_RE).filter((e) => !aliasMap.has(e.toLowerCase()))

  const isParaphraseShaped =
    numbers.length === 0 && years.length === 0 && entities.length === 0 && rawTokens.length >= 4

  return {
    raw,
    normalized: cleaned,
    expanded,
    tokens: rawTokens,
    numbers,
    units,
    years,
    entities,
    appliedAliases,
    isParaphraseShaped,
  }
}
