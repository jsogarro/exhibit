import { execFile } from "node:child_process"
import { readFile, statfs } from "node:fs/promises"
import { promisify } from "node:util"

import type { DiskSpace } from "../../domain/disk"

const execFileAsync = promisify(execFile)
const EXPECTED_READ_CODES = new Set(["ENOENT", "EACCES", "EPERM", "ENOTSUP"])

function isExpectedFsOrExecError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === "string" && EXPECTED_READ_CODES.has(code)
}

async function readOptionalText(loader: () => Promise<string>): Promise<string | null> {
  try {
    return await loader()
  } catch (err) {
    if (isExpectedFsOrExecError(err)) {
      return null
    }
    throw err
  }
}

export function createFsDiskSpace(): DiskSpace {
  return {
    async freeBytes(targetPath: string): Promise<number> {
      const stats = await statfs(targetPath)
      return stats.bavail * stats.bsize
    },

    async readMountTable(): Promise<string | null> {
      if (process.platform === "linux") {
        return readOptionalText(() => readFile("/proc/self/mountinfo", "utf8"))
      }
      if (process.platform === "darwin") {
        return readOptionalText(async () => {
          const { stdout } = await execFileAsync("/sbin/mount", [], { encoding: "utf8" })
          return stdout
        })
      }
      return null
    },
  }
}
