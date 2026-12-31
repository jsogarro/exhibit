import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { CorpusMeta } from "../../application/ports/catalog"
import { ensureFirstStart } from "../../application/workspace/first-start"
import { systemClock } from "../clock"
import { createNodeIdGen } from "../idgen"
import { type BuildMode, runMigrations } from "./migrations"
import { createSqliteCatalogStore, type SqliteCatalogStore } from "./store"

export interface PrepareDataRootOptions {
  readonly migrationsDir?: string
  readonly backupDir?: string
  readonly frozenPath?: string
  readonly clock?: Clock
  readonly idGen?: IdGen
  readonly buildMode?: BuildMode
  readonly appVersion?: string
  readonly busyTimeoutMs?: number
}

export interface PreparedDataRoot {
  readonly corpus: CorpusMeta
  readonly localUserId: Id<"usr">
  readonly defaultWorkspaceId: Id<"ws">
  readonly catalogPath: string
  readonly corpusJsonPath: string
}

async function ensureCorpusRow(
  store: SqliteCatalogStore,
  schemaVersion: number,
  clock: Clock,
): Promise<CorpusMeta> {
  return store.writer.write((db) => {
    const existing = db
      .prepare("select corpus_id, schema_version, created_at from corpus where singleton = 1")
      .get() as { corpus_id: string; schema_version: number; created_at: string } | undefined

    if (existing) {
      if (existing.schema_version !== schemaVersion) {
        db.prepare("update corpus set schema_version = ? where singleton = 1").run(schemaVersion)
      }
      return { corpusId: existing.corpus_id, schemaVersion, createdAt: existing.created_at }
    }

    const corpusId = randomUUID()
    const createdAt = clock.now().toISOString()
    db.prepare(
      "insert into corpus (singleton, corpus_id, schema_version, created_at) values (1, ?, ?, ?)",
    ).run(corpusId, schemaVersion, createdAt)
    return { corpusId, schemaVersion, createdAt }
  })
}

function writeCorpusJsonIfChanged(corpusJsonPath: string, corpus: CorpusMeta): void {
  const desiredJson = `${JSON.stringify(
    {
      corpus_id: corpus.corpusId,
      schema_version: corpus.schemaVersion,
      created_at: corpus.createdAt,
    },
    null,
    2,
  )}\n`

  const currentJson = existsSync(corpusJsonPath) ? readFileSync(corpusJsonPath, "utf8") : null
  if (currentJson !== desiredJson) {
    const tmpPath = `${corpusJsonPath}.tmp-${String(process.pid)}-${Math.random().toString(16).slice(2)}`
    writeFileSync(tmpPath, desiredJson, "utf8")
    renameSync(tmpPath, corpusJsonPath)
  }
}

export async function prepareDataRoot(
  rootPath: string,
  options: PrepareDataRootOptions = {},
): Promise<PreparedDataRoot> {
  const clock = options.clock ?? systemClock
  const idGen = options.idGen ?? createNodeIdGen(clock)
  const migrationsDir = options.migrationsDir ?? path.resolve(process.cwd(), "migrations")

  mkdirSync(rootPath, { recursive: true })
  const catalogPath = path.join(rootPath, "catalog.db")
  const corpusJsonPath = path.join(rootPath, "corpus.json")

  const migResult = runMigrations({
    dbPath: catalogPath,
    migrationsDir,
    backupDir: options.backupDir,
    frozenPath: options.frozenPath,
    clock,
    buildMode: options.buildMode,
    appVersion: options.appVersion,
  })

  const store = createSqliteCatalogStore({
    dbPath: catalogPath,
    clock,
    idGen,
    busyTimeoutMs: options.busyTimeoutMs,
  })

  try {
    const boot = await ensureFirstStart({ catalog: store, clock, idGen })
    const corpus = await ensureCorpusRow(store, migResult.schemaVersion, clock)
    writeCorpusJsonIfChanged(corpusJsonPath, corpus)
    return {
      corpus,
      localUserId: boot.userId,
      defaultWorkspaceId: boot.workspaceId,
      catalogPath,
      corpusJsonPath,
    }
  } finally {
    store.close()
  }
}
