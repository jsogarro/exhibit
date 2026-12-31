import { createHash } from "node:crypto"

import sharp from "sharp"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose, type AppContainer } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Clock } from "../../../core/domain/clock"
import type { Id } from "../../../core/domain/ids"

export interface SeededTrashRestoreFixture {
  readonly wsId: Id<"ws">
  readonly userId: Id<"usr">
  readonly docId: Id<"doc">
  readonly dvId: Id<"dv">
  readonly itmId: Id<"itm">
  readonly itvId: Id<"itv">
  readonly astId: Id<"ast">
  readonly pdfBytes: Uint8Array
  readonly cropBytes: Uint8Array
  readonly pageBytes: Uint8Array
}

interface SyntheticAssets {
  readonly pdfBytes: Uint8Array
  readonly cropBytes: Uint8Array
  readonly pageBytes: Uint8Array
  readonly pdfSha: string
  readonly cropSha: string
  readonly pageSha: string
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

async function buildSyntheticAssets(tokenWord: string): Promise<SyntheticAssets> {
  const pdfBytes = new TextEncoder().encode(`%PDF-1.4\n% ${tokenWord} synthetic payload\n%%EOF\n`)
  const cropBytes = new Uint8Array(
    await sharp({ create: { width: 16, height: 12, channels: 4, background: { r: 22, g: 94, b: 168, alpha: 1 } } })
      .png()
      .toBuffer(),
  )
  const pageBytes = new Uint8Array(
    await sharp({ create: { width: 32, height: 24, channels: 4, background: { r: 245, g: 245, b: 242, alpha: 1 } } })
      .png()
      .toBuffer(),
  )
  return {
    pdfBytes,
    cropBytes,
    pageBytes,
    pdfSha: sha256Hex(pdfBytes),
    cropSha: sha256Hex(cropBytes),
    pageSha: sha256Hex(pageBytes),
  }
}

async function writeSeedCatalogRows(params: {
  readonly container: AppContainer
  readonly wsId: Id<"ws">
  readonly nowIso: string
  readonly tokenWord: string
  readonly assets: SyntheticAssets
}): Promise<{ readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly itmId: Id<"itm">; readonly itvId: Id<"itv">; readonly astId: Id<"ast"> }> {
  const { container, wsId, nowIso, tokenWord, assets } = params
  const ids = {
    srcId: container.idGen.next("src"), pubId: container.idGen.next("pub"), serId: container.idGen.next("pser"),
    ednId: container.idGen.next("edn"), docId: container.idGen.next("doc"), dvId: container.idGen.next("dv"),
    itmId: container.idGen.next("itm"), itvId: container.idGen.next("itv"), astId: container.idGen.next("ast"),
  }
  const writer = (container.catalog as unknown as {
    readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> }
  }).writer

  await writer.write((db) => {
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'n4-src', '{}', ?)").run(wsId, ids.srcId, nowIso)
    db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Nordic Bank', 'nordic-bank')").run(wsId, ids.pubId)
    db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Macro Review', 'macro-review')").run(wsId, ids.serId, ids.pubId)
    db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, 'Q4 2025', '2025-12', '2025-12-15')").run(wsId, ids.ednId, ids.serId)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'n4-report.pdf', 'Macro Review Q4 2025', ?, ?, ?, ?)").run(wsId, ids.docId, ids.srcId, ids.pubId, ids.serId, ids.ednId, nowIso)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, ids.dvId, ids.docId, assets.pdfSha, assets.pdfBytes.byteLength, nowIso, nowIso)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(ids.dvId, wsId, ids.docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, width_pt, height_pt, status) values (?, ?, 1, ?, 612, 792, 'ok')").run(wsId, ids.dvId, assets.pageSha)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, ids.itmId, ids.docId, nowIso)
    db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, search_text, extraction_method, extraction_status, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', ?, 1, ?, 0.1, 0.2, 0.7, 0.4, ?, ?, 'stage1', 'complete', 'live', ?)").run(wsId, ids.itvId, ids.itmId, ids.dvId, `Chart 1. ${tokenWord} Credit Growth`, `Summary for ${tokenWord}`, assets.cropSha, `Chart 1. ${tokenWord} Credit Growth`, nowIso)
    db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 32, 24, 72, ?)").run(wsId, ids.astId, ids.dvId, assets.pageSha, nowIso)
  })

  return { docId: ids.docId, dvId: ids.dvId, itmId: ids.itmId, itvId: ids.itvId, astId: ids.astId }
}

export async function seedTrashRestoreCorpus(
  dir: string,
  clock: Clock,
  options: { readonly tokenWord?: string; readonly closeContainer?: boolean } = {},
): Promise<{ readonly container: AppContainer | null; readonly fixture: SeededTrashRestoreFixture }> {
  const tokenWord = options.tokenWord ?? "N4RestoreToken"
  const prepared = await prepareDataRoot(dir, { clock })
  const config = loadConfig({ CS_DATA_ROOT: dir }).config
  const container = compose(config, { clock, role: "worker" })
  const wsId = prepared.defaultWorkspaceId
  const userId = prepared.localUserId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-n4" }
  const assets = await buildSyntheticAssets(tokenWord)

  const lease = must(await container.leases.acquire("blobs", "seed-n4:1", 60_000))
  try {
    await container.blobs.put(scope, lease, assets.pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
    await container.blobs.put(scope, lease, assets.cropBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
    await container.blobs.put(scope, lease, assets.pageBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
  } finally {
    await container.leases.release("blobs", "seed-n4:1", lease.epoch)
  }

  const ids = await writeSeedCatalogRows({ container, wsId, nowIso: clock.now().toISOString(), tokenWord, assets })
  await must(container.services.index).indexKeywordForVersion(scope, ids.dvId, { vectorPending: false })

  const fixture: SeededTrashRestoreFixture = {
    wsId, userId, ...ids,
    pdfBytes: assets.pdfBytes, cropBytes: assets.cropBytes, pageBytes: assets.pageBytes,
  }
  if (options.closeContainer) {
    await container.close()
    return { container: null, fixture }
  }
  return { container, fixture }
}
