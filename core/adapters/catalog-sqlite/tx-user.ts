import type { Id } from "../../domain/ids"
import type {
  CatalogReader,
  CatalogTx,
  CollectionRepo,
  CommentRepo,
  NewCollection,
  NewComment,
  NewSavedSearch,
  SavedSearchRepo,
  WorkspaceScope,
} from "../../application/ports/catalog"
import {
  mapCollection,
  mapComment,
  mapSavedSearch,
  type RawCollectionRow,
  type RawCommentRow,
  type RawSavedSearchRow,
} from "./mappers"
import type { TxContext } from "./tx-ops"

function buildCollectionRepo(ctx: TxContext, reader: CatalogReader["collections"]): CollectionRepo {
  const { db, clock, idGen } = ctx
  return {
    ...reader,
    create(scope: WorkspaceScope, input: NewCollection) {
      const id = idGen.next("col")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into collection (workspace_id, id, name, description, owner_id, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)`,
      ).run(scope.workspaceId, id, input.name, input.description ?? null, input.ownerId, nowIso, nowIso)
      const row = db
        .prepare("select * from collection where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawCollectionRow
      return Promise.resolve(mapCollection(row))
    },
    delete(scope: WorkspaceScope, id: Id<"col">) {
      const nowIso = clock.now().toISOString()
      db.prepare(
        "update collection set deleted_at = ? where workspace_id = ? and id = ? and deleted_at is null",
      ).run(nowIso, scope.workspaceId, id)
      return Promise.resolve()
    },
  }
}

function buildCommentRepo(ctx: TxContext, reader: CatalogReader["comments"]): CommentRepo {
  const { db, clock, idGen } = ctx
  return {
    ...reader,
    create(scope: WorkspaceScope, input: NewComment) {
      const id = idGen.next("cmt")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into comment (workspace_id, id, target_type, target_id, anchor_json, author_id, body, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        scope.workspaceId,
        id,
        input.targetType,
        input.targetId,
        input.anchorJson ?? null,
        input.authorId,
        input.body,
        nowIso,
      )
      const row = db
        .prepare("select * from comment where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawCommentRow
      return Promise.resolve(mapComment(row))
    },
    softDelete(scope: WorkspaceScope, id: Id<"cmt">) {
      const nowIso = clock.now().toISOString()
      db.prepare(
        "update comment set deleted_at = ? where workspace_id = ? and id = ? and deleted_at is null",
      ).run(nowIso, scope.workspaceId, id)
      return Promise.resolve()
    },
  }
}

function buildSavedSearchRepo(ctx: TxContext, reader: CatalogReader["savedSearches"]): SavedSearchRepo {
  const { db, clock, idGen } = ctx
  return {
    ...reader,
    create(scope: WorkspaceScope, input: NewSavedSearch) {
      const id = idGen.next("svs")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into saved_search (workspace_id, id, owner_id, name, query_json, created_at)
         values (?, ?, ?, ?, ?, ?)`,
      ).run(scope.workspaceId, id, input.ownerId, input.name, input.queryJson, nowIso)
      const row = db
        .prepare("select * from saved_search where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawSavedSearchRow
      return Promise.resolve(mapSavedSearch(row))
    },
    softDelete(scope: WorkspaceScope, id: Id<"svs">) {
      const nowIso = clock.now().toISOString()
      db.prepare(
        "update saved_search set deleted_at = ? where workspace_id = ? and id = ? and deleted_at is null",
      ).run(nowIso, scope.workspaceId, id)
      return Promise.resolve()
    },
  }
}

export function buildUserRepos(
  ctx: TxContext,
  reader: CatalogReader,
): Pick<CatalogTx, "collections" | "comments" | "savedSearches"> {
  return {
    collections: buildCollectionRepo(ctx, reader.collections),
    comments: buildCommentRepo(ctx, reader.comments),
    savedSearches: buildSavedSearchRepo(ctx, reader.savedSearches),
  }
}
