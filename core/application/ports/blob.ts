import type { Id } from "../../domain/ids"
import type { WorkspaceScope } from "./catalog"
import type { LeaseHandle } from "./lease"

export interface BlobRef {
  readonly workspaceId: Id<"ws">
  readonly sha256: string
  readonly sizeBytes: number
  readonly mime: string
}

export interface BlobPutOptions {
  readonly mime: string
  readonly maxBytes: number
  readonly expectedSha256?: string
}

export interface BlobGetOptions {
  readonly range?: { readonly start: number; readonly end: number }
  readonly verify?: boolean
}

export interface BlobDeleteBatchOptions {
  readonly inBatch?: (clearedTombstoneIds: readonly Id<"tmb">[], txDb?: unknown) => void
  readonly onAfterBatch?: (info: { readonly batchSize: number; readonly holdMs: number }) => void
}

export interface BlobDeleteResult {
  readonly deleted: number
  readonly kept: number
}

export interface BlobStore {
  put(
    scope: WorkspaceScope,
    lease: LeaseHandle,
    body: ReadableStream<Uint8Array> | Uint8Array,
    options: BlobPutOptions,
  ): Promise<BlobRef>
  get(scope: WorkspaceScope, ref: BlobRef, options?: BlobGetOptions): Promise<ReadableStream<Uint8Array>>
  exists(scope: WorkspaceScope, sha256: string): Promise<boolean>
  deleteUnreferenced(
    lease: LeaseHandle,
    hashes?: readonly string[],
    options?: BlobDeleteBatchOptions,
  ): Promise<BlobDeleteResult>
  presign?(
    scope: WorkspaceScope,
    ref: BlobRef,
    options: { readonly ttlSeconds: number; readonly disposition: "inline" | "attachment" },
  ): Promise<string | null>
}
