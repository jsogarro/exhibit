import { writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import BetterSqlite3 from "better-sqlite3"

export type NumberQuerySlice =
  | "comma_number"
  | "decimal"
  | "percent"
  | "negative_paren"
  | "currency_scale"
  | "plain_number"

export interface G6bQuery {
  readonly id: string
  readonly query: string
  readonly expectedItemVersionId: string
  readonly expectedDocumentId: string
  readonly figureText: string
  readonly slice: NumberQuerySlice
}

export interface KeyFigureRecord {
  readonly itemVersionId: string
  readonly documentId: string
  readonly title: string
  readonly valueText: string
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

export function classifyNumberSlice(valueText: string): NumberQuerySlice {
  const trimmed = valueText.trim()
  if (/^\([\d,.]+\)$/.test(trimmed)) return "negative_paren"
  if (trimmed.includes("%")) return "percent"
  if (/[$€£¥]|(?:bn|mn|tn|m|b|k)$/i.test(trimmed)) return "currency_scale"
  if (trimmed.includes(",")) return "comma_number"
  if (trimmed.includes(".")) return "decimal"
  return "plain_number"
}

function titleAnchorTokens(title: string): string {
  return title
    .replace(/[^A-Za-z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 3)
    .slice(0, 3)
    .join(" ")
}

export function generateG6bQueries(
  figures: readonly KeyFigureRecord[],
  seed: number,
): readonly G6bQuery[] {
  const sorted = figures.toSorted((a, b) =>
    a.itemVersionId.localeCompare(b.itemVersionId) || a.valueText.localeCompare(b.valueText),
  )
  const rng = mulberry32(seed)
  const shuffled = [...sorted]
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = shuffled[i]
    shuffled[i] = shuffled[j]
    shuffled[j] = tmp
  }

  return shuffled.map((fig, index) => {
    const anchor = titleAnchorTokens(fig.title)
    const figureText = fig.valueText.trim()
    const query = anchor ? `${anchor} ${figureText}` : figureText
    return {
      id: `g6b-${String(index + 1).padStart(4, "0")}`,
      query,
      expectedItemVersionId: fig.itemVersionId,
      expectedDocumentId: fig.documentId,
      figureText,
      slice: classifyNumberSlice(figureText),
    }
  })
}

const KEY_FIGURE_RE = /(?:\(\d[\d,]*(?:\.\d+)?\)|[$€£¥]\d[\d,]*(?:\.\d+)?(?:bn|mn|tn|m|b|k)?|\d[\d,]*(?:\.\d+)?%|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+)/gi

function extractRowFigures(row: {
  item_version_id: string
  document_id: string
  title: string
  search_text: string
}): KeyFigureRecord[] {
  const seen = new Set<string>()
  const out: KeyFigureRecord[] = []
  for (const m of row.search_text.matchAll(KEY_FIGURE_RE)) {
    const val = m[0].trim()
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push({
      itemVersionId: row.item_version_id,
      documentId: row.document_id,
      title: row.title,
      valueText: val,
    })
  }
  return out
}

export function extractKeyFiguresFromCatalog(dataRoot: string): readonly KeyFigureRecord[] {
  const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
  try {
    const rows = db
      .prepare(
        `select iv.id as item_version_id, dv.document_id, iv.title, iv.search_text
         from item_version iv
         join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where iv.status = 'live' and d.deleted_at is null
         order by iv.id asc`,
      )
      .all() as { item_version_id: string; document_id: string; title: string; search_text: string }[]

    return rows.flatMap(extractRowFigures)
  } finally {
    db.close()
  }
}

// One record per published, numeric, non-header table_cell, anchored on its table's title.
export function extractCellFiguresFromCatalog(dataRoot: string): readonly KeyFigureRecord[] {
  const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
  try {
    const rows = db
      .prepare(
        `select tc.item_version_id, dv.document_id, iv.title, tc.text
         from table_cell tc
         join item_version iv on iv.workspace_id = tc.workspace_id and iv.id = tc.item_version_id
         join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where iv.status = 'live' and d.deleted_at is null and tc.is_header = 0 and tc.num is not null
         order by tc.item_version_id asc, tc.r asc, tc.c asc`,
      )
      .all() as { item_version_id: string; document_id: string; title: string; text: string }[]
    return rows.map((r) => ({ itemVersionId: r.item_version_id, documentId: r.document_id, title: r.title, valueText: r.text.trim() }))
  } finally {
    db.close()
  }
}

function readFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name)
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : undefined
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const argv = process.argv.slice(2)
  const dataRoot = readFlag(argv, "--data-root")
  const outPath = readFlag(argv, "--out")
  const seedRaw = readFlag(argv, "--seed")
  const seed = seedRaw ? Number(seedRaw) : 7
  if (!dataRoot || !outPath) {
    console.error("Usage: tsx bench/vector/g6b-queries.ts --data-root <dir> --out <file> [--seed <n>] [--cells]")
    process.exit(1)
  }
  const figures = extractKeyFiguresFromCatalog(path.resolve(dataRoot))
  const cells = argv.includes("--cells") ? extractCellFiguresFromCatalog(path.resolve(dataRoot)) : null
  if (cells?.length === 0) {
    console.error(`No published table_cell values under ${dataRoot} (${String(figures.length)} key figures); run stage 2 and re-publish first`)
    process.exit(1)
  }
  const queries = generateG6bQueries([...figures, ...(cells ?? [])], seed)
  const payload = {
    schemaVersion: "cs.bench.g6b-queries/1",
    seed,
    count: queries.length,
    ...(cells ? { keyFigureCount: figures.length, cellCount: cells.length } : {}),
    queries,
  }
  writeFileSync(path.resolve(outPath), `${JSON.stringify(payload, null, 2)}\n`, "utf8")
  console.log(`Generated ${String(queries.length)} G6b queries -> ${outPath}`)
}
