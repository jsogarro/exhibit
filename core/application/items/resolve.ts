import type { Id } from "../../domain/ids"
import { type Principal, toWorkspaceScope } from "../local/principal"

export interface ResolvedItemVersion {
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly ordinal: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly titlePrinted: boolean
  readonly summary: string
  readonly status: "staged" | "live" | "superseded"
  readonly cropSha256: string | null
  readonly pageImageSha256: string | null
  readonly supersededBy: Id<"itv"> | null
}

export interface ItemResolveStore {
  getItemVersion(workspaceId: Id<"ws">, itemVersionId: Id<"itv">): Promise<ResolvedItemVersion | null>
  getLiveItemVersion(workspaceId: Id<"ws">, itemId: Id<"itm">): Promise<ResolvedItemVersion | null>
  listByDocumentVersion(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly ResolvedItemVersion[]>
}

export interface ItemReadService {
  resolveVersion(principal: Principal, itemVersionId: Id<"itv">): Promise<ResolvedItemVersion | null>
  resolveItem(
    principal: Principal,
    itemId: Id<"itm">,
    options?: { readonly versionId?: Id<"itv"> },
  ): Promise<ResolvedItemVersion | null>
  listByDocumentVersion(principal: Principal, documentVersionId: Id<"dv">): Promise<readonly ResolvedItemVersion[]>
}

export function createItemReadService(store: ItemResolveStore): ItemReadService {
  return {
    resolveVersion(principal, itemVersionId) {
      const scope = toWorkspaceScope(principal, "item-resolve-version")
      return store.getItemVersion(scope.workspaceId, itemVersionId)
    },
    async resolveItem(principal, itemId, options) {
      const scope = toWorkspaceScope(principal, "item-resolve")
      if (options?.versionId) {
        const ver = await store.getItemVersion(scope.workspaceId, options.versionId)
        return ver?.itemId === itemId ? ver : null
      }
      return store.getLiveItemVersion(scope.workspaceId, itemId)
    },
    listByDocumentVersion(principal, documentVersionId) {
      const scope = toWorkspaceScope(principal, "item-list-version")
      return store.listByDocumentVersion(scope.workspaceId, documentVersionId)
    },
  }
}
