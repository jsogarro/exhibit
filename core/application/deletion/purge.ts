import { performance } from "node:perf_hooks"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { BlobStore } from "../ports/blob"
import type { EmbedCache } from "../ports/embed-cache"
import type { LeaseStore } from "../ports/lease"
import type { SearchIndex } from "../ports/search-index"
import type { PurgeHookRegistry } from "./hooks"
import { executePurgeCatalogTx } from "./purge-catalog-tx"
import {
  acquireLeaseWaiting,
  defaultSleep,
  markDocumentTrashedInOwnTx,
  removeNonCatalogEntries,
  runIdFreeFileSweeps,
  runPurgeBlobStep,
} from "./purge-steps"
import { appendTombstoneLine } from "./replay"
import type { SqlDbLike, SqlWriterLike } from "./types"

export interface RunDocumentPurgeDeps {
  readonly dataRoot: string
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly idGen: IdGen
  readonly leaseTtlMs: number
  readonly blobsLeaseWaitMs: number
  readonly searchIndex?: SearchIndex
  readonly embedCache?: EmbedCache
  readonly hooks?: PurgeHookRegistry
  readonly enqueuePurgeCompactInTx?: (
    db: SqlDbLike,
    scope: {
      readonly workspaceId: Id<"ws">
      readonly actor: { readonly kind: "system"; readonly component: string }
      readonly requestId: string
    },
  ) => void
  readonly sleep?: (ms: number) => Promise<void>
  readonly onBeforePurgeTx?: () => void
  readonly onInsidePurgeTxBeforeCommit?: () => void
  readonly onBeforeTombstoneFileAppend?: () => void
  readonly onAfterPurgeTxBeforeBlobStep?: () => void
  readonly onAfterDeleteBatch?: (info: { readonly batchSize: number; readonly holdMs: number }) => void
  readonly onAfterBlobStepBeforeFileSweep?: () => void
  readonly onPurgeTxTiming?: (durationMs: number) => void
}

export interface RunDocumentPurgeInput {
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly ownerId: string
  readonly deletedBy: string | null
}

export interface RunDocumentPurgeResult {
  readonly tombstoneId: Id<"tmb">
  readonly resumedBlobStepOnly: boolean
  readonly listedBlobHashes: readonly string[]
  readonly deletedBlobs: number
  readonly keptBlobs: number
}

function readRefsBeforePurge(
  writer: SqlWriterLike,
  workspaceId: Id<"ws">,
  documentId: Id<"doc">,
): { readonly versionIds: readonly Id<"dv">[]; readonly itemVersionIds: readonly Id<"itv">[] } {
  return writer.readOnly((db) => {
    const versionIds = (
      db
        .prepare("select id from document_version where workspace_id = ? and document_id = ?")
        .all(workspaceId, documentId) as { readonly id: Id<"dv"> }[]
    ).map((r) => r.id)
    const itemVersionIds =
      versionIds.length > 0
        ? (
            db
              .prepare(
                `select id from item_version where workspace_id = ? and document_version_id in (${versionIds.map(() => "?").join(", ")})`,
              )
              .all(workspaceId, ...versionIds) as { readonly id: Id<"itv"> }[]
          ).map((r) => r.id)
        : []
    return { versionIds, itemVersionIds }
  })
}

async function executeFreshDocumentPurge(
  deps: RunDocumentPurgeDeps,
  input: RunDocumentPurgeInput,
  sleep: (ms: number) => Promise<void>,
): Promise<RunDocumentPurgeResult> {
  const nowIso = deps.clock.now().toISOString()
  await markDocumentTrashedInOwnTx({ writer: deps.writer, workspaceId: input.workspaceId, documentId: input.documentId, nowIso })
  const refs = readRefsBeforePurge(deps.writer, input.workspaceId, input.documentId)

  // 3. Remove index.db docs and embeddings.db owner+cache entries idempotently BEFORE the purge transaction
  await removeNonCatalogEntries({
    ...deps,
    workspaceId: input.workspaceId,
    ownerId: input.ownerId,
    versionIds: refs.versionIds,
    itemVersionIds: refs.itemVersionIds,
    sleep,
  })
  deps.onBeforePurgeTx?.()

  const tombstoneId = deps.idGen.next("tmb")
  const txStart = performance.now()
  const txRes = await deps.writer.unitOfWork((db) =>
    executePurgeCatalogTx({
      db, workspaceId: input.workspaceId, documentId: input.documentId, tombstoneId, nowIso,
      deletedBy: input.deletedBy, hooks: deps.hooks,
      enqueuePurgeCompactInTx: deps.enqueuePurgeCompactInTx,
      onInsidePurgeTxBeforeCommit: deps.onInsidePurgeTxBeforeCommit,
    }),
  )
  deps.onPurgeTxTiming?.(performance.now() - txStart)
  if (!txRes) throw new Error(`Document ${input.documentId} not found for purge`)

  deps.onBeforeTombstoneFileAppend?.()
  appendTombstoneLine(deps.dataRoot, {
    id: tombstoneId, workspaceId: input.workspaceId, entityType: "document",
    entityId: input.documentId, locator: txRes.locator, sha256: txRes.pdfSha256,
    deletedAt: nowIso, deletedBy: input.deletedBy,
  })
  deps.onAfterPurgeTxBeforeBlobStep?.()

  const blobRes = await runPurgeBlobStep({ ...deps, workspaceId: input.workspaceId, tombstoneId, ownerId: input.ownerId, sleep })
  deps.onAfterBlobStepBeforeFileSweep?.()
  await runIdFreeFileSweeps(deps.dataRoot, deps.writer)
  return { tombstoneId, resumedBlobStepOnly: false, listedBlobHashes: txRes.listedBlobHashes, deletedBlobs: blobRes.deleted, keptBlobs: blobRes.kept }
}

export async function runDocumentPurge(
  deps: RunDocumentPurgeDeps,
  input: RunDocumentPurgeInput,
): Promise<RunDocumentPurgeResult> {
  const sleep = deps.sleep ?? defaultSleep
  const docLeaseName = `doc:${input.workspaceId}:${input.documentId}`
  // Hold doc:<ws>:<doc> before any removal so purge runs after in-flight ingest/publish stops (D178, V4A-03)
  const docLease = await acquireLeaseWaiting({
    leases: deps.leases,
    clock: deps.clock,
    name: docLeaseName,
    ownerId: input.ownerId,
    ttlMs: deps.leaseTtlMs,
    maxWaitMs: deps.blobsLeaseWaitMs,
    sleep,
  })

  try {
    const existingTmb = deps.writer.readOnly((db) =>
      db
        .prepare("select id from tombstone where workspace_id = ? and entity_type = 'document' and entity_id = ? limit 1")
        .get(input.workspaceId, input.documentId) as { readonly id: Id<"tmb"> } | undefined,
    )
    if (existingTmb) {
      const blobRes = await runPurgeBlobStep({
        ...deps,
        workspaceId: input.workspaceId,
        tombstoneId: existingTmb.id,
        ownerId: input.ownerId,
        sleep,
      })
      deps.onAfterBlobStepBeforeFileSweep?.()
      await runIdFreeFileSweeps(deps.dataRoot, deps.writer)
      return {
        tombstoneId: existingTmb.id,
        resumedBlobStepOnly: true,
        listedBlobHashes: [],
        deletedBlobs: blobRes.deleted,
        keptBlobs: blobRes.kept,
      }
    }
    return await executeFreshDocumentPurge(deps, input, sleep)
  } finally {
    await deps.leases.release(docLease.name, docLease.ownerId, docLease.epoch)
  }
}
