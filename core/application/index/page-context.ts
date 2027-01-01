import { extractItemPageContext } from "../../domain/search/page-context"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { IndexableItemRow } from "./types"

function isMissingBlobError(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) return false
  const code = (err as { readonly code?: unknown }).code
  return code === "blob_not_found" || code === "blob_missing"
}

async function readStreamUtf8(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder("utf-8").decode(combined)
}

export async function readPageTextBlob(
  blobs: BlobStore,
  scope: WorkspaceScope,
  sha256: string,
): Promise<string | null> {
  try {
    const stream = await blobs.get(
      scope,
      { workspaceId: scope.workspaceId, sha256, sizeBytes: 0, mime: "text/plain" },
      { verify: true },
    )
    return await readStreamUtf8(stream)
  } catch (err) {
    if (isMissingBlobError(err)) return null
    throw err
  }
}

export async function hydrateBatchPageContext(params: {
  readonly rows: readonly IndexableItemRow[]
  readonly scope: WorkspaceScope
  readonly blobs?: BlobStore
  readonly pageTextCache: Map<string, string | null>
}): Promise<readonly IndexableItemRow[]> {
  const { rows, scope, blobs, pageTextCache } = params
  if (!blobs || rows.length === 0) return rows

  const out: IndexableItemRow[] = []
  for (const row of rows) {
    if (row.pageContext.length > 0 || !row.pageTextSha256) {
      out.push(row)
      continue
    }
    const sha = row.pageTextSha256
    let pageText = pageTextCache.get(sha)
    if (pageText === undefined) {
      pageText = await readPageTextBlob(blobs, scope, sha)
      pageTextCache.set(sha, pageText)
    }
    const pageContext = pageText ? extractItemPageContext(pageText, row.bbox ?? null) : ""
    out.push(pageContext.length > 0 ? { ...row, pageContext } : row)
  }
  return out
}
