import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

export interface CanaryScanHit {
  readonly file: string
  readonly needle: string
}

export interface CanaryScanResult {
  readonly scannedFiles: number
  readonly hits: readonly CanaryScanHit[]
}

export interface ScanCanaryOptions {
  readonly dataRoot: string
  readonly needles: readonly string[]
  readonly filesOnly?: readonly string[]
  readonly ignoreFiles?: readonly string[]
}

function collectFilesRecursive(dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collectFilesRecursive(full, out)
    else if (entry.isFile()) out.push(full)
  }
}

function listDataRootScanFiles(dataRoot: string): string[] {
  const files: string[] = []
  const direct = [
    path.join(dataRoot, "catalog.db"),
    path.join(dataRoot, "catalog.db-wal"),
    path.join(dataRoot, "index", "index.db"),
    path.join(dataRoot, "index", "index.db-wal"),
    path.join(dataRoot, "cache", "embeddings.db"),
    path.join(dataRoot, "cache", "embeddings.db-wal"),
  ]
  for (const f of direct) {
    if (existsSync(f)) files.push(f)
  }
  collectFilesRecursive(path.join(dataRoot, "blobs"), files)
  collectFilesRecursive(path.join(dataRoot, "inbox"), files)
  collectFilesRecursive(path.join(dataRoot, "tmp"), files)
  return files
}

export function scanCanaryResidue(options: ScanCanaryOptions): CanaryScanResult {
  const ignore = new Set((options.ignoreFiles ?? []).map((p) => path.resolve(p)))
  const rawFiles = options.filesOnly
    ? options.filesOnly.flatMap((f) => [f, `${f}-wal`]).filter((f) => existsSync(f))
    : listDataRootScanFiles(options.dataRoot)

  const uniqueFiles = Array.from(new Set(rawFiles.map((f) => path.resolve(f)))).filter(
    (f) => !ignore.has(f),
  )

  const needleBuffers = options.needles
    .filter((n) => n.length > 0)
    .map((n) => ({ needle: n, buf: Buffer.from(n, "utf8") }))

  const hits: CanaryScanHit[] = []
  for (const file of uniqueFiles) {
    const content = readFileSync(file)
    for (const { needle, buf } of needleBuffers) {
      if (content.includes(buf)) {
        hits.push({ file, needle })
      }
    }
  }
  return { scannedFiles: uniqueFiles.length, hits }
}
