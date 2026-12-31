import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { createFsBlobStore } from "../../core/adapters/blob-fs"
import { blobStorageKey } from "../../core/adapters/blob-fs/io"
import { prepareDataRoot } from "../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../core/adapters/idgen"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../core/adapters/queue-sqlite"
import type { Id } from "../../core/domain/ids"
import { runDocumentPurge } from "../../core/application/deletion/purge"

export interface ThousandPagesPurgeBenchOptions {
  readonly dataRoot: string
  readonly pageCount?: number
  readonly busyTimeoutMs?: number
}

export interface ThousandPagesPurgeBenchResult {
  readonly totalBlobHashes: number
  readonly batchSizes: readonly number[]
  readonly maxBatchHoldMs: number
  readonly remainingTombstoneBlobs: number
}

async function seedThousandPagesFixture(params: {
  readonly dataRoot: string
  readonly writer: ReturnType<typeof createSqliteCatalogStore>["writer"]
  readonly wsId: Id<"ws">
  readonly srcId: string
  readonly docId: string
  readonly dvId: string
  readonly now: string
  readonly pageCount: number
}): Promise<void> {
  const { dataRoot, writer, wsId, srcId, docId, dvId, now, pageCount } = params
  const pdfBytes = Buffer.from("%PDF-1.4 bench-1000-pages")
  const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
  const pageBlobs: { readonly pageNo: number; readonly sha: string; readonly key: string; readonly bytes: Buffer }[] = []
  for (let i = 1; i <= pageCount; i += 1) {
    const bytes = Buffer.from(`bench-page-image-${String(i)}`)
    const sha = createHash("sha256").update(bytes).digest("hex")
    pageBlobs.push({ pageNo: i, sha, key: blobStorageKey(wsId, sha), bytes })
  }

  const pdfKey = blobStorageKey(wsId, pdfSha)
  const pdfFull = path.join(dataRoot, pdfKey)
  mkdirSync(path.dirname(pdfFull), { recursive: true })
  writeFileSync(pdfFull, pdfBytes)
  for (const pb of pageBlobs) {
    const full = path.join(dataRoot, pb.key)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, pb.bytes)
  }

  await writer.write((db) => {
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
    db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, ?, 'application/pdf', ?, ?)").run(wsId, pdfSha, pdfBytes.byteLength, pdfKey, now)
    const insBlob = db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, ?, 'image/jpeg', ?, ?)")
    for (const pb of pageBlobs) {
      insBlob.run(wsId, pb.sha, pb.bytes.byteLength, pb.key, now)
    }
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'thousand.pdf', 'Thousand Pages', ?, ?)").run(wsId, docId, srcId, now, now)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, pageCount, now)
    const insPage = db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, ?, ?, 'ok')")
    for (const pb of pageBlobs) {
      insPage.run(wsId, dvId, pb.pageNo, pb.sha)
    }
  })
}

export async function runThousandPagesPurgeBench(
  options: ThousandPagesPurgeBenchOptions,
): Promise<ThousandPagesPurgeBenchResult> {
  const pageCount = options.pageCount ?? 1_000
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  const idGen = createNodeIdGen(clock)
  const prepared = await prepareDataRoot(options.dataRoot, { clock })
  const store = createSqliteCatalogStore({
    dbPath: path.join(options.dataRoot, "catalog.db"),
    clock,
    idGen,
    role: "worker",
    busyTimeoutMs: options.busyTimeoutMs ?? 5_000,
  })
  const leases = createSqliteLeaseStore({ writer: store.writer, clock })
  const blobs = createFsBlobStore({ dataRoot: options.dataRoot, writer: store.writer, clock, role: "worker" })
  const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })

  try {
    const wsId = prepared.defaultWorkspaceId
    const docId = idGen.next("doc")
    await seedThousandPagesFixture({
      dataRoot: options.dataRoot, writer: store.writer, wsId,
      srcId: idGen.next("src"), docId, dvId: idGen.next("dv"), now: clock.now().toISOString(), pageCount,
    })

    const batchSizes: number[] = []
    let maxBatchHoldMs = 0
    const res = await runDocumentPurge(
      {
        dataRoot: options.dataRoot, writer: store.writer, blobs, leases, clock, idGen,
        leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
        enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        onAfterDeleteBatch: (info) => {
          batchSizes.push(info.batchSize)
          if (info.holdMs > maxBatchHoldMs) maxBatchHoldMs = info.holdMs
        },
      },
      { workspaceId: wsId, documentId: docId, ownerId: "purge:bench-1000", deletedBy: prepared.localUserId },
    )
    const remainingTombstoneBlobs = store.writer.readOnly((db) =>
      (db.prepare("select count(*) as c from tombstone_blob where workspace_id = ?").get(wsId) as { c: number }).c,
    )
    return { totalBlobHashes: res.listedBlobHashes.length, batchSizes, maxBatchHoldMs, remainingTombstoneBlobs }
  } finally {
    store.close()
  }
}
