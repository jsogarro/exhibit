import type { Id } from "../../domain/ids"
import type {
  BlobMetaInput,
  CatalogReader,
  CatalogTx,
  DocumentMetadata,
  DocumentRepo,
  ItemRepo,
  NewDocument,
  NewDocumentVersion,
  NewItem,
  NewItemVersion,
  NewPage,
  NewSource,
  VersionRepo,
  WorkspaceScope,
} from "../../application/ports/catalog"
import {
  mapDocument,
  mapDocumentVersion,
  mapItem,
  mapItemVersion,
  mapSource,
  type RawDocumentRow,
  type RawDocumentVersionRow,
  type RawItemRow,
  type RawItemVersionRow,
  type RawSourceRow,
} from "./mappers"
import { buildCatalogReader } from "./reader"
import { buildTxOps, type TxContext } from "./tx-ops"
import { buildUserRepos } from "./tx-user"

function buildDocumentRepo(ctx: TxContext, reader: CatalogReader["documents"]): DocumentRepo {
  const { db, clock, idGen } = ctx
  return {
    ...reader,
    upsertByLocator(scope: WorkspaceScope, input: NewDocument) {
      const existing = db
        .prepare("select * from document where workspace_id = ? and source_id = ? and locator = ?")
        .get(scope.workspaceId, input.sourceId, input.locator) as RawDocumentRow | undefined
      if (existing) {
        return Promise.resolve(mapDocument(existing))
      }
      const id = idGen.next("doc")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into document (workspace_id, id, source_id, locator, title, created_by, created_at)
         values (?, ?, ?, ?, ?, ?, ?)`,
      ).run(scope.workspaceId, id, input.sourceId, input.locator, input.title ?? null, input.createdBy ?? null, nowIso)
      const row = db
        .prepare("select * from document where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawDocumentRow
      return Promise.resolve(mapDocument(row))
    },

    setMetadata(scope: WorkspaceScope, id: Id<"doc">, meta: DocumentMetadata) {
      db.prepare("update document set title = ? where workspace_id = ? and id = ?").run(
        meta.title ?? null,
        scope.workspaceId,
        id,
      )
      return Promise.resolve()
    },

    softDelete(scope: WorkspaceScope, id: Id<"doc">) {
      const nowIso = clock.now().toISOString()
      db.prepare(
        "update document set deleted_at = ? where workspace_id = ? and id = ? and deleted_at is null",
      ).run(nowIso, scope.workspaceId, id)
      return Promise.resolve()
    },
  }
}

function buildVersionRepo(ctx: TxContext): VersionRepo {
  const { db, clock, idGen } = ctx
  return {
    create(scope: WorkspaceScope, input: NewDocumentVersion) {
      const existing = db
        .prepare(
          "select * from document_version where workspace_id = ? and document_id = ? and pdf_sha256 = ?",
        )
        .get(scope.workspaceId, input.documentId, input.pdfSha256) as RawDocumentVersionRow | undefined
      if (existing) {
        return Promise.resolve(mapDocumentVersion(existing))
      }
      const id = idGen.next("dv")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_by, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        scope.workspaceId,
        id,
        input.documentId,
        input.versionNo,
        input.pdfSha256,
        input.sizeBytes,
        input.pageCount ?? null,
        input.state ?? "received",
        input.createdBy ?? null,
        nowIso,
      )
      const row = db
        .prepare("select * from document_version where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawDocumentVersionRow
      return Promise.resolve(mapDocumentVersion(row))
    },
  }
}

function buildItemRepo(ctx: TxContext, reader: CatalogReader["items"]): ItemRepo {
  const { db, clock, idGen } = ctx
  return {
    ...reader,
    create(scope: WorkspaceScope, input: NewItem) {
      const id = idGen.next("itm")
      const nowIso = clock.now().toISOString()
      db.prepare(
        "insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)",
      ).run(scope.workspaceId, id, input.documentId, input.kind, nowIso)
      const row = db
        .prepare("select * from item where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawItemRow
      return Promise.resolve(mapItem(row))
    },

    createVersion(scope: WorkspaceScope, input: NewItemVersion) {
      const id = idGen.next("itv")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into item_version (
           workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
           title, title_printed, summary, search_text, extraction_method, status, created_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        scope.workspaceId,
        id,
        input.itemId,
        input.documentVersionId,
        input.pageNo,
        input.ordinal,
        input.kind,
        input.title,
        input.titlePrinted ? 1 : 0,
        input.summary,
        input.searchText,
        input.extractionMethod,
        input.status,
        nowIso,
      )
      const row = db
        .prepare("select * from item_version where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawItemVersionRow
      return Promise.resolve(mapItemVersion(row))
    },
  }
}

export function buildCatalogTx(ctx: TxContext): CatalogTx {
  const { db, clock, idGen } = ctx
  const reader = buildCatalogReader(() => db)

  return {
    sources: {
      ...reader.sources,
      create(scope: WorkspaceScope, input: NewSource) {
        const id = idGen.next("src")
        const nowIso = clock.now().toISOString()
        db.prepare(
          `insert into source (workspace_id, id, kind, name, config_json, created_by, created_at)
           values (?, ?, ?, ?, ?, ?, ?)`,
        ).run(scope.workspaceId, id, input.kind, input.name, input.configJson, input.createdBy ?? null, nowIso)
        const row = db
          .prepare("select * from source where workspace_id = ? and id = ?")
          .get(scope.workspaceId, id) as RawSourceRow
        return Promise.resolve(mapSource(row))
      },
    },
    documents: buildDocumentRepo(ctx, reader.documents),
    versions: buildVersionRepo(ctx),
    pages: {
      upsert(scope: WorkspaceScope, input: NewPage) {
        db.prepare(
          `insert into page (workspace_id, document_version_id, page_no, status)
           values (?, ?, ?, ?)
           on conflict (workspace_id, document_version_id, page_no) do update set status = excluded.status`,
        ).run(scope.workspaceId, input.documentVersionId, input.pageNo, input.status)
        return Promise.resolve()
      },
    },
    blobs: {
      putMeta(scope: WorkspaceScope, input: BlobMetaInput) {
        const nowIso = clock.now().toISOString()
        db.prepare(
          `insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at)
           values (?, ?, ?, ?, ?, ?)`,
        ).run(scope.workspaceId, input.sha256, input.sizeBytes, input.mime, input.storageKey, nowIso)
        return Promise.resolve()
      },
    },
    items: buildItemRepo(ctx, reader.items),
    ...buildUserRepos(ctx, reader),
    ...buildTxOps(ctx),
  }
}
