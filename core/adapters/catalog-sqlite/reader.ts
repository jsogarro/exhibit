import type Database from "better-sqlite3"

import type { Id } from "../../domain/ids"
import type {
  CatalogReader,
  CommentRow,
  Cursor,
  DocumentReader,
  DocumentRow,
  ItemReader,
  ItemVersionRow,
  Page,
  WorkspaceScope,
} from "../../application/ports/catalog"
import {
  mapCollection,
  mapComment,
  mapDocument,
  mapItemVersion,
  mapJob,
  mapSavedSearch,
  mapSource,
  type RawCollectionRow,
  type RawCommentRow,
  type RawDocumentRow,
  type RawItemVersionRow,
  type RawJobRow,
  type RawSavedSearchRow,
  type RawSourceRow,
} from "./mappers"

function buildDocumentReader(getDb: () => Database.Database): DocumentReader {
  return {
    get(scope: WorkspaceScope, id: Id<"doc">) {
      const row = getDb()
        .prepare("select * from document where workspace_id = ? and id = ?")
        .get(scope.workspaceId, id) as RawDocumentRow | undefined
      return Promise.resolve(row ? mapDocument(row) : null)
    },

    list(scope: WorkspaceScope, cursor?: Cursor, limit = 50): Promise<Page<DocumentRow>> {
      const rows = (
        cursor
          ? getDb()
              .prepare(
                "select * from document where workspace_id = ? and deleted_at is null and id > ? order by id limit ?",
              )
              .all(scope.workspaceId, cursor, limit + 1)
          : getDb()
              .prepare(
                "select * from document where workspace_id = ? and deleted_at is null order by id limit ?",
              )
              .all(scope.workspaceId, limit + 1)
      ) as RawDocumentRow[]
      const hasMore = rows.length > limit
      const mapped = (hasMore ? rows.slice(0, limit) : rows).map(mapDocument)
      return Promise.resolve({
        rows: mapped,
        nextCursor: hasMore ? mapped[mapped.length - 1].id : null,
      })
    },
  }
}

function hydrateLiveItems(
  db: Database.Database,
  scope: WorkspaceScope,
  ids: readonly Id<"itv">[],
): { readonly items: readonly ItemVersionRow[]; readonly dropped: number } {
  if (ids.length === 0) {
    return { items: [], dropped: 0 }
  }
  const placeholders = ids.map(() => "?").join(", ")
  const rows = db
    .prepare(
      `select iv.* from item_version iv
       join item i on i.workspace_id = iv.workspace_id and i.id = iv.item_id
       join document d on d.workspace_id = i.workspace_id and d.id = i.document_id
       where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null
         and iv.id in (${placeholders})`,
    )
    .all(scope.workspaceId, ...ids) as RawItemVersionRow[]
  const byId = new Map(rows.map((r) => [r.id, mapItemVersion(r)]))
  const items: ItemVersionRow[] = []
  let dropped = 0
  for (const id of ids) {
    const found = byId.get(id)
    if (found) {
      items.push(found)
    } else {
      dropped += 1
    }
  }
  return { items, dropped }
}

function listLiveItems(
  db: Database.Database,
  scope: WorkspaceScope,
  opts: { readonly cursor?: Cursor; readonly limit: number },
): Page<ItemVersionRow> {
  const rows = (
    opts.cursor
      ? db
          .prepare(
            `select iv.* from item_version iv
             join item i on i.workspace_id = iv.workspace_id and i.id = iv.item_id
             join document d on d.workspace_id = i.workspace_id and d.id = i.document_id
             where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null and iv.id > ?
             order by iv.id limit ?`,
          )
          .all(scope.workspaceId, opts.cursor, opts.limit + 1)
      : db
          .prepare(
            `select iv.* from item_version iv
             join item i on i.workspace_id = iv.workspace_id and i.id = iv.item_id
             join document d on d.workspace_id = i.workspace_id and d.id = i.document_id
             where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null
             order by iv.id limit ?`,
          )
          .all(scope.workspaceId, opts.limit + 1)
  ) as RawItemVersionRow[]
  const hasMore = rows.length > opts.limit
  const mapped = (hasMore ? rows.slice(0, opts.limit) : rows).map(mapItemVersion)
  return {
    rows: mapped,
    nextCursor: hasMore ? mapped[mapped.length - 1].id : null,
  }
}

function buildItemReader(getDb: () => Database.Database): ItemReader {
  return {
    hydrateLive: (scope, ids) => Promise.resolve(hydrateLiveItems(getDb(), scope, ids)),
    listLive: (scope, cursor, limit = 50) =>
      Promise.resolve(listLiveItems(getDb(), scope, { cursor, limit })),
  }
}

function buildUserReaders(
  getDb: () => Database.Database,
): Pick<CatalogReader, "collections" | "comments" | "savedSearches" | "jobs"> {
  return {
    collections: {
      get(scope: WorkspaceScope, id: Id<"col">) {
        const row = getDb()
          .prepare("select * from collection where workspace_id = ? and id = ? and deleted_at is null")
          .get(scope.workspaceId, id) as RawCollectionRow | undefined
        return Promise.resolve(row ? mapCollection(row) : null)
      },
    },
    comments: {
      listByTarget(scope: WorkspaceScope, targetType: CommentRow["targetType"], targetId: string) {
        const rows = getDb()
          .prepare(
            `select * from comment
             where workspace_id = ? and target_type = ? and target_id = ? and deleted_at is null
             order by created_at, id`,
          )
          .all(scope.workspaceId, targetType, targetId) as RawCommentRow[]
        return Promise.resolve(rows.map(mapComment))
      },
    },
    savedSearches: {
      get(scope: WorkspaceScope, id: Id<"svs">) {
        const row = getDb()
          .prepare("select * from saved_search where workspace_id = ? and id = ? and deleted_at is null")
          .get(scope.workspaceId, id) as RawSavedSearchRow | undefined
        return Promise.resolve(row ? mapSavedSearch(row) : null)
      },
    },
    jobs: {
      get(scope: WorkspaceScope, id: Id<"job">) {
        const row = getDb()
          .prepare("select * from job where workspace_id = ? and id = ?")
          .get(scope.workspaceId, id) as RawJobRow | undefined
        return Promise.resolve(row ? mapJob(row) : null)
      },
      list(scope: WorkspaceScope) {
        const rows = getDb()
          .prepare("select * from job where workspace_id = ? order by created_at desc, id desc")
          .all(scope.workspaceId) as RawJobRow[]
        return Promise.resolve(rows.map(mapJob))
      },
    },
  }
}

export function buildCatalogReader(getDb: () => Database.Database): CatalogReader {
  return {
    sources: {
      get(scope: WorkspaceScope, id: Id<"src">) {
        const row = getDb()
          .prepare("select * from source where workspace_id = ? and id = ?")
          .get(scope.workspaceId, id) as RawSourceRow | undefined
        return Promise.resolve(row ? mapSource(row) : null)
      },
      list(scope: WorkspaceScope) {
        const rows = getDb()
          .prepare("select * from source where workspace_id = ? order by id")
          .all(scope.workspaceId) as RawSourceRow[]
        return Promise.resolve(rows.map(mapSource))
      },
    },
    documents: buildDocumentReader(getDb),
    items: buildItemReader(getDb),
    ...buildUserReaders(getDb),
  }
}
