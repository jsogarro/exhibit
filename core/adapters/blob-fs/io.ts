import { createHash } from "node:crypto"
import {
  closeSync,
  createReadStream,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  writeSync,
} from "node:fs"
import * as path from "node:path"

import type { Id } from "../../domain/ids"
import { BlobCorruptError, BlobNotFoundError, BlobTooLargeError } from "./errors"

const SHA256_RE = /^[0-9a-f]{64}$/
const WORKSPACE_ID_RE = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/

export function isValidSha256(sha256: string): boolean {
  return SHA256_RE.test(sha256)
}

export function blobStorageKey(workspaceId: Id<"ws">, sha256: string): string {
  if (!WORKSPACE_ID_RE.test(workspaceId)) {
    throw new Error(`Invalid workspace id for blob path: ${workspaceId}`)
  }
  if (!SHA256_RE.test(sha256)) {
    throw new BlobNotFoundError(sha256)
  }
  return `blobs/w/${workspaceId}/${sha256.slice(0, 2)}/${sha256}`
}

export function blobObjectPath(dataRoot: string, workspaceId: Id<"ws">, sha256: string): string {
  return path.join(dataRoot, blobStorageKey(workspaceId, sha256))
}

export function sanitizeJobDir(ownerId: string): string {
  const jobPart = ownerId.split(":")[0] || "unknown"
  return jobPart.replace(/[^a-zA-Z0-9_-]/g, "_")
}

export function chunkArray<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

async function pumpStreamToFd(params: {
  readonly fd: number
  readonly body: ReadableStream<Uint8Array>
  readonly maxBytes: number
  readonly hasher: ReturnType<typeof createHash>
}): Promise<number> {
  const reader = params.body.getReader()
  let sizeBytes = 0
  let done = false
  while (!done) {
    const res = await reader.read()
    done = res.done
    const chunk = res.value
    if (!chunk || chunk.byteLength === 0) continue
    sizeBytes += chunk.byteLength
    if (sizeBytes > params.maxBytes) {
      await reader.cancel()
      throw new BlobTooLargeError(params.maxBytes)
    }
    writeSync(params.fd, chunk)
    params.hasher.update(chunk)
  }
  return sizeBytes
}

export async function writeBodyToTempFile(params: {
  readonly tmpPath: string
  readonly body: ReadableStream<Uint8Array> | Uint8Array
  readonly maxBytes: number
}): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  const { tmpPath, body, maxBytes } = params
  mkdirSync(path.dirname(tmpPath), { recursive: true })
  const fd = openSync(tmpPath, "w")
  const hasher = createHash("sha256")
  let closed = false

  try {
    let sizeBytes: number
    if (body instanceof Uint8Array) {
      if (body.byteLength > maxBytes) throw new BlobTooLargeError(maxBytes)
      if (body.byteLength > 0) {
        writeSync(fd, body)
        hasher.update(body)
      }
      sizeBytes = body.byteLength
    } else {
      sizeBytes = await pumpStreamToFd({ fd, body, maxBytes, hasher })
    }
    fsyncSync(fd)
    return { sha256: hasher.digest("hex"), sizeBytes }
  } catch (err) {
    closeSync(fd)
    closed = true
    rmSync(tmpPath, { force: true })
    throw err
  } finally {
    if (!closed) closeSync(fd)
  }
}

export function createBlobReadStream(params: {
  readonly filePath: string
  readonly expectedSha256: string
  readonly range?: { readonly start: number; readonly end: number }
  readonly verify?: boolean
}): ReadableStream<Uint8Array> {
  const { filePath, expectedSha256, range, verify } = params
  const nodeStream = range
    ? createReadStream(filePath, { start: range.start, end: range.end })
    : createReadStream(filePath)
  const hasher = verify && !range ? createHash("sha256") : null

  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: string | Buffer) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
        const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        hasher?.update(view)
        controller.enqueue(view)
      })
      nodeStream.on("end", () => {
        if (hasher && hasher.digest("hex") !== expectedSha256) {
          controller.error(new BlobCorruptError(expectedSha256))
          return
        }
        controller.close()
      })
      nodeStream.on("error", (err) => { controller.error(err) })
    },
    cancel() {
      nodeStream.destroy()
    },
  })
}
