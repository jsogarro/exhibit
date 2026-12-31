import { existsSync, readdirSync, rmSync } from "node:fs"
import * as path from "node:path"

export interface TmpSweepOptions {
  readonly rootPath: string
  readonly isJobActive: (jobDirName: string) => Promise<boolean> | boolean
}

export async function sweepTmpJobDirs(options: TmpSweepOptions): Promise<readonly string[]> {
  const tmpDir = path.join(options.rootPath, "tmp")
  if (!existsSync(tmpDir)) {
    return []
  }

  const removed: string[] = []
  for (const entry of readdirSync(tmpDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const active = await options.isJobActive(entry.name)
    if (!active) {
      rmSync(path.join(tmpDir, entry.name), { recursive: true, force: true })
      removed.push(entry.name)
    }
  }
  return removed
}
