import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import type { IndexGenerationFactory } from "../../application/index/types"
import type { EmbedCache } from "../../application/ports/embed-cache"
import type { SearchIndex } from "../../application/ports/search-index"
import type { PrivacyLevel } from "../../domain/ai/privacy"
import { route } from "../../domain/ai/route"
import type { ValidatedRuleTable } from "../../domain/ai/rule-table"
import { AliasTableSchema } from "../../domain/search/normalize"
import { parseStrengthCalibration, type StrengthCalibration } from "../../domain/search/strength"
import type { CatalogWriter } from "../catalog-sqlite/writer"
import { createSqliteEmbedCache, type SqliteEmbedCache } from "../embed-cache"
import { txnGuard } from "../txn-guard"
import { createSqliteSearchIndex } from "./index"

const FALLBACK_CALIBRATION: StrengthCalibration = {
  schemaVersion: "cs.calibration.strength/1",
  placeholder: true,
  measuredRows: {},
  intercept: -1.4,
  weights: {
    bm25InvRank: 1.6,
    bm25NormScore: 1.2,
    vectorCosine: 2.1,
    armsAgreeing: 1.1,
    rerankScore: 1.5,
    matchedTitleOrCells: 0.8,
  },
  strongThreshold: 0.55,
}

export function loadAliasesFromFs(configDir?: string): Readonly<Record<string, string>> {
  const base = configDir ?? path.join(/*turbopackIgnore: true*/ process.cwd(), "config")
  const p = path.join(/*turbopackIgnore: true*/ base, "aliases.json")
  if (!existsSync(/*turbopackIgnore: true*/ p)) return {}
  try {
    return AliasTableSchema.parse(JSON.parse(readFileSync(/*turbopackIgnore: true*/ p, "utf8"))).aliases
  } catch {
    return {}
  }
}

export function loadStrengthCalibrationFromFs(configDir?: string): StrengthCalibration {
  const evalRoot = configDir
    ? path.resolve(/*turbopackIgnore: true*/ configDir, "..", "eval")
    : path.join(/*turbopackIgnore: true*/ process.cwd(), "eval")
  const primary = path.join(/*turbopackIgnore: true*/ evalRoot, "calibration", "strength.json")
  const placeholder = path.join(/*turbopackIgnore: true*/ evalRoot, "calibration", "strength.placeholder.json")
  const target = existsSync(/*turbopackIgnore: true*/ primary) ? primary : placeholder
  if (!existsSync(/*turbopackIgnore: true*/ target)) return FALLBACK_CALIBRATION
  try {
    return parseStrengthCalibration(JSON.parse(readFileSync(/*turbopackIgnore: true*/ target, "utf8")))
  } catch {
    return FALLBACK_CALIBRATION
  }
}

export function resolveEmbedSpec(
  ruleTable: ValidatedRuleTable,
  privacy: PrivacyLevel,
): { readonly dims: number; readonly modelFingerprint: string } {
  try {
    const decision = route(ruleTable, {
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      task: "embed.text",
      inputs: {},
      constraints: { privacy, maxCostUsd: 1 },
      jobId: null,
    })
    const cat = ruleTable.catalogById.get(decision.model)
    const dims = decision.params.dimensions ?? cat?.dims ?? 256
    return { dims, modelFingerprint: `${decision.model}:${String(dims)}` }
  } catch {
    return { dims: 256, modelFingerprint: "openai/text-embedding-3-small:256" }
  }
}

export function createLazySqliteEmbedCache(opts: {
  readonly dbPath: string
  readonly role: "web" | "worker"
  readonly busyTimeoutMs: number
}): EmbedCache & { close(): void } {
  let inner: SqliteEmbedCache | null = null
  const open = (): SqliteEmbedCache => {
    inner ??= createSqliteEmbedCache(opts)
    return inner
  }
  return {
    get: (key) => (existsSync(opts.dbPath) || inner ? open().get(key) : Promise.resolve(null)),
    put: (input) => open().put(input),
    recordOwner: (input) => open().recordOwner(input),
    putWithOwner: (input) => open().putWithOwner(input),
    listOwners: (wsId, dvId) =>
      existsSync(opts.dbPath) || inner ? open().listOwners(wsId, dvId) : Promise.resolve([]),
    deleteByDocumentVersions: (wsId, dvIds) =>
      existsSync(opts.dbPath) || inner
        ? (open().deleteByDocumentVersions?.(wsId, dvIds) ?? Promise.resolve({ deletedOwners: 0, deletedEntries: 0 }))
        : Promise.resolve({ deletedOwners: 0, deletedEntries: 0 }),
    close() {
      inner?.close()
      inner = null
    },
  }
}

function readCatalogIndexMeta(writer: CatalogWriter | null): { readonly corpusId: string; readonly activeGen: number } {
  if (!writer) return { corpusId: "cor_01ARZ3NDEKTSV4RRFFQ69G5FAV", activeGen: 1 }
  let corpusId = "cor_01ARZ3NDEKTSV4RRFFQ69G5FAV"
  let activeGen = 1
  try {
    const c = writer.readOnly((db) => db.prepare("select corpus_id from corpus where singleton = 1").get() as { corpus_id: string } | undefined)
    if (c?.corpus_id) corpusId = c.corpus_id
  } catch {
    // default fallback
  }
  try {
    const g = writer.readOnly(
      (db) => db.prepare("select generation from index_generation where state = 'active' order by generation desc limit 1").get() as { generation: number } | undefined,
    )
    if (g?.generation) activeGen = g.generation
  } catch {
    // default fallback
  }
  return { corpusId, activeGen }
}

export function createManagedSqliteIndexFactory(params: {
  readonly dataRoot: string
  readonly writer: CatalogWriter | null
  readonly ruleTable: ValidatedRuleTable
  readonly privacyLevel: PrivacyLevel
  readonly role: "web" | "worker"
  readonly busyTimeoutMs: number
  readonly overrideIndex?: SearchIndex
}): { readonly factory: IndexGenerationFactory; readonly closeAll: () => Promise<void> } {
  const opened: SearchIndex[] = []
  const spec = resolveEmbedSpec(params.ruleTable, params.privacyLevel)

  const openSqliteGen = (generation: number, adoptExistingGenerationSpec: boolean): SearchIndex => {
    const { corpusId } = readCatalogIndexMeta(params.writer)
    const raw = createSqliteSearchIndex({
      dbPath: path.join(params.dataRoot, "index", "index.db"),
      corpusId,
      generation,
      dims: spec.dims,
      modelFingerprint: spec.modelFingerprint,
      expectedDims: spec.dims,
      expectedModelFingerprint: spec.modelFingerprint,
      adoptExistingGenerationSpec,
      role: params.role,
      busyTimeoutMs: params.busyTimeoutMs,
      useWorkerThread: params.role === "web",
    })
    opened.push(raw)
    return txnGuard(raw, { name: "SearchIndex" })
  }

  let activeIndex: SearchIndex | null = params.overrideIndex
    ? txnGuard(params.overrideIndex, { name: "SearchIndex" })
    : null

  return {
    factory: {
      getActiveIndex: () => {
        activeIndex ??= openSqliteGen(readCatalogIndexMeta(params.writer).activeGen, true)
        return activeIndex
      },
      openGeneration: (generation) => Promise.resolve(openSqliteGen(generation, false)),
      setActiveIndex: (next) => { activeIndex = next },
    },
    async closeAll(): Promise<void> {
      for (const idx of opened) await idx.close?.()
      opened.length = 0
    },
  }
}
