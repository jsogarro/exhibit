import type { DiskSpace } from "../../domain/disk"
import type { Id } from "../../domain/ids"
import type { CatalogFiles, CorpusMeta } from "../ports/catalog"
import { sweepTmpJobDirs } from "./tmp-sweep"
import {
  type DataRootClassification,
  DataRootError,
  verifyDataRoot,
} from "./verify"

export interface PreparedRootSummary {
  readonly corpus: CorpusMeta
  readonly localUserId: Id<"usr">
  readonly defaultWorkspaceId: Id<"ws">
  readonly catalogPath: string
  readonly corpusJsonPath: string
}

export interface OpenDataRootOptions {
  readonly catalogFiles: CatalogFiles
  readonly disk: DiskSpace
  readonly mode?: "prepare" | "verify-only"
  readonly prepare?: (rootPath: string) => Promise<PreparedRootSummary>
  readonly isJobActive?: (jobDirName: string) => Promise<boolean> | boolean
  readonly onWarn?: (message: string) => void
  readonly skipRealpath?: boolean
}

export interface OpenDataRootResult {
  readonly initialState: DataRootClassification
  readonly corpus: CorpusMeta
  readonly sweptTmpDirs: readonly string[]
}

export async function openDataRoot(
  rootPath: string,
  options: OpenDataRootOptions,
): Promise<OpenDataRootResult> {
  const mode = options.mode ?? "prepare"

  // Always verify before any write or migration (D185, V4A-19)
  const pre = await verifyDataRoot(rootPath, {
    catalogFiles: options.catalogFiles,
    disk: options.disk,
    onWarn: options.onWarn,
    skipRealpath: options.skipRealpath,
  })

  if (mode === "verify-only") {
    if (pre.state !== "prepared" || !pre.corpus) {
      throw new DataRootError("not_prepared", "Data root has not been prepared yet")
    }
    return { initialState: pre.state, corpus: pre.corpus, sweptTmpDirs: [] }
  }

  if (!options.prepare) {
    throw new DataRootError("not_prepared", "No prepare handler configured for data root open")
  }

  const prepared = await options.prepare(rootPath)
  const post = await verifyDataRoot(rootPath, {
    catalogFiles: options.catalogFiles,
    disk: options.disk,
    onWarn: options.onWarn,
    skipRealpath: options.skipRealpath,
  })

  if (post.state !== "prepared" || !post.corpus) {
    throw new DataRootError("not_prepared", "Data root failed post-open verification")
  }

  const sweptTmpDirs = options.isJobActive
    ? await sweepTmpJobDirs({ rootPath, isJobActive: options.isJobActive })
    : []

  return {
    initialState: pre.state,
    corpus: prepared.corpus,
    sweptTmpDirs,
  }
}
