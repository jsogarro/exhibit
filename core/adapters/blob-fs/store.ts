import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type {
  BlobDeleteBatchOptions,
  BlobDeleteResult,
  BlobGetOptions,
  BlobPutOptions,
  BlobRef,
  BlobStore,
} from "../../application/ports/blob"
import type { WorkspaceScope } from "../../application/ports/catalog"
import { LeaseRequiredError, type LeaseHandle } from "../../application/ports/lease"
import type { CatalogRole, CatalogWriter } from "../catalog-sqlite/writer"
import {
  assertActiveBlobsLeaseInDb,
  buildNotReferencedPredicate,
  runDeleteBatch,
  type FsBlobStoreHooks,
} from "./delete-batch"
import { BlobHashMismatchError, BlobMissingError, BlobNotFoundError } from "./errors"
import {
  blobObjectPath,
  blobStorageKey,
  chunkArray,
  createBlobReadStream,
  isValidSha256,
  sanitizeJobDir,
  writeBodyToTempFile,
} from "./io"

const DELETE_BATCH_SIZE = 100

export interface FsBlobStoreOptions {
  readonly dataRoot: string
  readonly writer: CatalogWriter
  readonly clock: Clock
  readonly role?: CatalogRole
  readonly hooks?: FsBlobStoreHooks
}

export interface FsBlobStore extends BlobStore {
  assertPresent(scope: WorkspaceScope, sha256: string): Promise<void>
  listTombstoneBlobHashes(): Promise<readonly string[]>
}

async function putBlobObject(params: {
  readonly options: FsBlobStoreOptions
  readonly role: CatalogRole
  readonly scope: WorkspaceScope
  readonly lease: LeaseHandle
  readonly body: ReadableStream<Uint8Array> | Uint8Array
  readonly putOptions: BlobPutOptions
}): Promise<BlobRef> {
  const { options, role, scope, lease, body, putOptions } = params
  if (role === "web" || lease.name !== "blobs") throw new LeaseRequiredError("put")
  const tmpPath = path.join(
    options.dataRoot,
    "tmp",
    sanitizeJobDir(lease.ownerId),
    `${String(process.pid)}-${randomBytes(8).toString("hex")}.tmp`,
  )
  const { sha256, sizeBytes } = await writeBodyToTempFile({ tmpPath, body, maxBytes: putOptions.maxBytes })
  try {
    if (putOptions.expectedSha256 && sha256 !== putOptions.expectedSha256) {
      throw new BlobHashMismatchError(putOptions.expectedSha256, sha256)
    }
    await options.hooks?.afterTmpWriteBeforeRename?.()
    const key = blobStorageKey(scope.workspaceId, sha256)
    const finalPath = path.join(options.dataRoot, key)

    // Insert blob row FIRST, then rename into place (V23)
    await options.writer.write((db) => {
      const nowIso = options.clock.now().toISOString()
      assertActiveBlobsLeaseInDb({ db, lease, nowIso, operation: "put" })
      db.prepare(
        `insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at)
         values (?, ?, ?, ?, ?, ?)`,
      ).run(scope.workspaceId, sha256, sizeBytes, putOptions.mime, key, nowIso)
    })

    await options.hooks?.afterRowInsertBeforeRename?.()

    mkdirSync(path.dirname(finalPath), { recursive: true })
    renameSync(tmpPath, finalPath)
    return { workspaceId: scope.workspaceId, sha256, sizeBytes, mime: putOptions.mime }
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

async function deleteUnreferencedBlobs(params: {
  readonly options: FsBlobStoreOptions
  readonly role: CatalogRole
  readonly notRefSql: string
  readonly lease: LeaseHandle
  readonly hashes?: readonly string[]
  readonly deleteOptions?: BlobDeleteBatchOptions
}): Promise<BlobDeleteResult> {
  const { options, role, notRefSql, lease, hashes, deleteOptions } = params
  if (role === "web" || lease.name !== "blobs") throw new LeaseRequiredError("deleteUnreferenced")
  const targetHashes =
    hashes === undefined
      ? options.writer.readOnly((db) => {
          const rows = db
            .prepare(`select distinct sha256 from blob where ${notRefSql} order by sha256 asc`)
            .all() as { readonly sha256: string }[]
          return rows.map((r) => r.sha256)
        })
      : Array.from(new Set(hashes))

  if (targetHashes.length === 0) {
    await options.writer.write((db) => {
      assertActiveBlobsLeaseInDb({ db, lease, nowIso: options.clock.now().toISOString(), operation: "deleteUnreferenced" })
    })
    return { deleted: 0, kept: 0 }
  }

  let deleted = 0
  let kept = 0
  for (const batch of chunkArray(targetHashes, DELETE_BATCH_SIZE)) {
    const res = await runDeleteBatch({
      dataRoot: options.dataRoot,
      writer: options.writer,
      clock: options.clock,
      notRefSql,
      lease,
      batchHashes: batch,
      batchOpts: deleteOptions,
      hooks: options.hooks,
    })
    deleted += res.deleted
    kept += res.kept
  }
  return { deleted, kept }
}

function getBlobStream(
  dataRoot: string,
  scope: WorkspaceScope,
  params: { readonly ref: BlobRef; readonly getOptions?: BlobGetOptions },
): Promise<ReadableStream<Uint8Array>> {
  if (params.ref.workspaceId !== scope.workspaceId) return Promise.reject(new BlobNotFoundError(params.ref.sha256))
  const filePath = blobObjectPath(dataRoot, scope.workspaceId, params.ref.sha256)
  if (!existsSync(filePath)) return Promise.reject(new BlobNotFoundError(params.ref.sha256))
  return Promise.resolve(
    createBlobReadStream({
      filePath,
      expectedSha256: params.ref.sha256,
      range: params.getOptions?.range,
      verify: params.getOptions?.verify,
    }),
  )
}

function checkBlobExists(options: FsBlobStoreOptions, scope: WorkspaceScope, sha256: string): Promise<boolean> {
  if (!isValidSha256(sha256) || !existsSync(blobObjectPath(options.dataRoot, scope.workspaceId, sha256))) {
    return Promise.resolve(false)
  }
  return Promise.resolve(
    options.writer.readOnly((db) =>
      Boolean(db.prepare("select 1 from blob where workspace_id = ? and sha256 = ?").get(scope.workspaceId, sha256)),
    ),
  )
}

function listTombstones(writer: CatalogWriter): Promise<readonly string[]> {
  return Promise.resolve(
    writer.readOnly((db) =>
      (db.prepare("select distinct sha256 from tombstone_blob order by sha256 asc").all() as { readonly sha256: string }[]).map(
        (r) => r.sha256,
      ),
    ),
  )
}

export function createFsBlobStore(options: FsBlobStoreOptions): FsBlobStore {
  const role = options.role ?? "worker"
  const notRefSql = buildNotReferencedPredicate("blob")
  return {
    put(...args: Parameters<BlobStore["put"]>) {
      const [scope, lease, body, putOptions] = args
      return putBlobObject({ options, role, scope, lease, body, putOptions })
    },
    get: (scope, ref, getOptions) => getBlobStream(options.dataRoot, scope, { ref, getOptions }),
    exists: (scope, sha256) => checkBlobExists(options, scope, sha256),
    async assertPresent(scope, sha256) {
      if (!(await checkBlobExists(options, scope, sha256))) throw new BlobMissingError(sha256)
    },
    listTombstoneBlobHashes: () => listTombstones(options.writer),
    deleteUnreferenced: (lease, hashes, deleteOptions) =>
      deleteUnreferencedBlobs({ options, role, notRefSql, lease, hashes, deleteOptions }),
    presign: () => Promise.resolve(null),
  }
}
