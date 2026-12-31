import { existsSync, readFileSync, realpathSync } from "node:fs"
import * as path from "node:path"

import type { DiskSpace } from "../../domain/disk"
import type { CatalogFiles, CatalogInspectResult, CorpusMeta } from "../ports/catalog"
import {
  detectSyncFolder,
  findLongestPrefixMount,
  isDeniedFsType,
  parseMountTable,
} from "./mounts"

export type DataRootErrorCode =
  | "corpus_mismatch"
  | "non_wal_catalog"
  | "denied_filesystem"
  | "sync_folder"
  | "not_prepared"

export class DataRootError extends Error {
  readonly code: DataRootErrorCode

  constructor(code: DataRootErrorCode, message: string) {
    super(message)
    this.name = "DataRootError"
    this.code = code
  }
}

export type DataRootClassification = "fresh" | "interrupted_init" | "prepared"

export interface VerifyDataRootResult {
  readonly state: DataRootClassification
  readonly corpus: CorpusMeta | null
}

export interface VerifyDataRootOptions {
  readonly catalogFiles: CatalogFiles
  readonly disk: DiskSpace
  readonly onWarn?: (message: string) => void
  readonly skipRealpath?: boolean
}

function resolveCheckPath(rootPath: string, skipRealpath: boolean): string {
  const resolved = path.resolve(rootPath)
  if (skipRealpath) return resolved
  let probe = resolved
  const tail: string[] = []
  while (!existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) return resolved
    tail.unshift(path.basename(probe))
    probe = parent
  }
  return path.join(realpathSync(probe), ...tail)
}

function readCorpusJson(corpusJsonPath: string): CorpusMeta {
  try {
    const parsed = JSON.parse(readFileSync(corpusJsonPath, "utf8")) as Record<string, unknown>
    if (
      typeof parsed.corpus_id !== "string" ||
      parsed.corpus_id.length === 0 ||
      typeof parsed.schema_version !== "number" ||
      typeof parsed.created_at !== "string"
    ) {
      throw new DataRootError("corpus_mismatch", "corpus.json is malformed or incomplete")
    }
    return {
      corpusId: parsed.corpus_id,
      schemaVersion: parsed.schema_version,
      createdAt: parsed.created_at,
    }
  } catch (err) {
    if (err instanceof DataRootError) throw err
    throw new DataRootError("corpus_mismatch", "corpus.json could not be parsed")
  }
}

async function checkStorageLocation(
  checkPath: string,
  disk: DiskSpace,
  onWarn?: (message: string) => void,
): Promise<void> {
  const syncLabel = detectSyncFolder(checkPath)
  if (syncLabel) {
    throw new DataRootError(
      "sync_folder",
      `Data root is inside an unsupported cloud-synced folder (${syncLabel})`,
    )
  }

  const mountText = await disk.readMountTable()
  if (mountText === null) {
    onWarn?.("Unable to read filesystem mount table; skipping filesystem type check")
    return
  }

  const matched = findLongestPrefixMount(checkPath, parseMountTable(mountText))
  if (matched && isDeniedFsType(matched.fsType)) {
    throw new DataRootError(
      "denied_filesystem",
      `Data root is on an unsupported filesystem type (${matched.fsType})`,
    )
  }
}

async function inspectCatalogSettled(
  catalogFiles: CatalogFiles,
  catalogPath: string,
): Promise<CatalogInspectResult> {
  let inspected = await catalogFiles.inspect(catalogPath)
  const migrateLockPath = `${catalogPath}.migrate.lock`
  for (
    let attempt = 0;
    attempt < 50 && inspected.exists && inspected.journalMode === "other" && existsSync(migrateLockPath);
    attempt += 1
  ) {
    await new Promise((r) => setTimeout(r, 20))
    inspected = await catalogFiles.inspect(catalogPath)
  }
  return inspected
}

function classifyExistingCatalog(
  inspected: CatalogInspectResult,
  corpusJsonPath: string,
  hasCorpusJson: boolean,
): VerifyDataRootResult {
  if (inspected.journalMode !== "wal") {
    throw new DataRootError("non_wal_catalog", "Catalog database must use WAL journal mode")
  }
  if (inspected.corpus === null) {
    if (hasCorpusJson) {
      throw new DataRootError("corpus_mismatch", "corpus.json is present while catalog corpus metadata is missing")
    }
    return { state: "interrupted_init", corpus: null }
  }
  if (!hasCorpusJson) {
    return { state: "interrupted_init", corpus: inspected.corpus }
  }
  const fileCorpus = readCorpusJson(corpusJsonPath)
  if (fileCorpus.corpusId !== inspected.corpus.corpusId) {
    throw new DataRootError("corpus_mismatch", "corpus.json corpus_id does not match the catalog corpus row")
  }
  return { state: "prepared", corpus: inspected.corpus }
}

export async function verifyDataRoot(
  rootPath: string,
  options: VerifyDataRootOptions,
): Promise<VerifyDataRootResult> {
  const checkPath = resolveCheckPath(rootPath, options.skipRealpath ?? false)
  await checkStorageLocation(checkPath, options.disk, options.onWarn)

  const catalogPath = path.join(rootPath, "catalog.db")
  const corpusJsonPath = path.join(rootPath, "corpus.json")
  const hasCorpusJson = existsSync(corpusJsonPath)
  const inspected = await inspectCatalogSettled(options.catalogFiles, catalogPath)

  if (!inspected.exists) {
    if (hasCorpusJson) {
      throw new DataRootError("corpus_mismatch", "corpus.json is present without a catalog database")
    }
    return { state: "fresh", corpus: null }
  }
  return classifyExistingCatalog(inspected, corpusJsonPath, hasCorpusJson)
}
