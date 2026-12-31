import { createHash } from "node:crypto"
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import * as path from "node:path"

import type { ScannedFolderFile, SourceFolderScanner } from "../../application/ports/source-folder"

function walkPdfFiles(rootDir: string, relDir = ""): ScannedFolderFile[] {
  const fullDir = relDir ? path.join(rootDir, relDir) : rootDir
  if (!existsSync(fullDir)) {
    return []
  }
  const results: ScannedFolderFile[] = []
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    const absPath = path.join(rootDir, rel)
    if (entry.isDirectory()) {
      results.push(...walkPdfFiles(rootDir, rel))
    } else if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
      const st = statSync(absPath)
      results.push({ locator: rel, absPath, sizeBytes: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return results.toSorted((a, b) => a.locator.localeCompare(b.locator))
}

function hashFileStream(absPath: string): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const hasher = createHash("sha256")
    let sizeBytes = 0
    const stream = createReadStream(absPath)
    stream.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      sizeBytes += buf.byteLength
      hasher.update(buf)
    })
    stream.on("end", () => {
      resolve({ sha256: hasher.digest("hex"), sizeBytes })
    })
    stream.on("error", reject)
  })
}

function copyFileStreamWithCap(
  absPath: string,
  destPath: string,
  maxBytes: number,
): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  mkdirSync(path.dirname(destPath), { recursive: true })
  return new Promise((resolve, reject) => {
    const hasher = createHash("sha256")
    let sizeBytes = 0
    let failed = false
    const reader = createReadStream(absPath)
    const writer = createWriteStream(destPath)

    const abort = (err: Error): void => {
      if (failed) return
      failed = true
      reader.destroy()
      writer.destroy()
      rmSync(destPath, { force: true })
      reject(err)
    }

    reader.on("data", (chunk: string | Buffer) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
      sizeBytes += buf.byteLength
      if (sizeBytes > maxBytes) {
        abort(Object.assign(new Error("File exceeds max upload bytes"), { code: "too_large" }))
        return
      }
      hasher.update(buf)
      if (!writer.write(buf)) {
        reader.pause()
        writer.once("drain", () => { reader.resume() })
      }
    })
    reader.on("end", () => {
      if (!failed) writer.end()
    })
    reader.on("error", abort)
    writer.on("error", abort)
    writer.on("finish", () => {
      if (!failed) resolve({ sha256: hasher.digest("hex"), sizeBytes })
    })
  })
}

export function createFsSourceFolderScanner(): SourceFolderScanner {
  return {
    async scan(rootDir, options) {
      const first = walkPdfFiles(rootDir)
      const delayMs = options?.stabilityDelayMs ?? 0
      if (delayMs <= 0) {
        return first
      }
      await new Promise((r) => setTimeout(r, delayMs))
      const stable: ScannedFolderFile[] = []
      for (const file of first) {
        if (!existsSync(file.absPath)) continue
        const st = statSync(file.absPath)
        if (st.size === file.sizeBytes && st.mtimeMs === file.mtimeMs) {
          stable.push(file)
        }
      }
      return stable
    },
    hashFile: hashFileStream,
    copyToInbox: copyFileStreamWithCap,
  }
}
