import type { CanonicalItem, CanonicalPage } from "../../domain/canonical/page.schema"
import type { Hasher, Id, IdGen } from "../../domain/ids"
import { matchItemsExact, type PreviousItemRef } from "../../domain/matching/items"
import { type ExtractionCacheStore, lookupCachedPage } from "../extraction-cache"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"

export interface ReusePageParams {
  readonly cacheStore: ExtractionCacheStore
  readonly blobs: BlobStore
  readonly scope: WorkspaceScope
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly pageNo: number
  readonly widthPt: number | null
  readonly heightPt: number | null
  readonly hasText: boolean
  readonly textSha256: string | null
  readonly imageSha256: string
  readonly renderSha256: string
  readonly extractorFingerprint: string
  readonly routePolicyVersion: string
  readonly force: boolean
  readonly unclaimedPrevious: PreviousItemRef[]
  readonly hasher: Hasher
  readonly idGen: IdGen
}

export interface ReusePageResult {
  readonly hit: true
  readonly reusedArtifactId: Id<"art">
  readonly page: CanonicalPage
}

function claimMatchedPrevious(
  unclaimedPrevious: PreviousItemRef[],
  matchedItemIds: ReadonlySet<Id<"itm">>,
): void {
  for (let i = unclaimedPrevious.length - 1; i >= 0; i -= 1) {
    if (matchedItemIds.has(unclaimedPrevious[i].itemId)) {
      unclaimedPrevious.splice(i, 1)
    }
  }
}

export function assignItemIdsFromPrevious(params: {
  readonly items: readonly {
    readonly kind: "chart" | "table"
    readonly title: string
    readonly parentFigureTitle?: string | null
    readonly panelLabel?: string | null
    readonly summary: string
    readonly keyFigures?: readonly string[]
    readonly canonicalHashInput?: string
    readonly pageNo: number
    readonly ordinal: number
  }[]
  readonly unclaimedPrevious: PreviousItemRef[]
  readonly hasher: Hasher
  readonly idGen: IdGen
}): readonly Id<"itm">[] {
  const { items, unclaimedPrevious, hasher, idGen } = params
  if (items.length === 0) return []
  const matchRes = matchItemsExact({
    previous: unclaimedPrevious,
    incoming: items,
    hasher,
    allocateItemId: () => idGen.next("itm"),
  })
  const matched = new Set(
    matchRes.assignments.filter((a) => a.matched).map((a) => a.itemId),
  )
  claimMatchedPrevious(unclaimedPrevious, matched)
  return matchRes.assignments.map((a) => a.itemId)
}

async function rebuildCachedItems(
  params: ReusePageParams,
  cachedItems: readonly CanonicalItem[],
): Promise<CanonicalItem[]> {
  const assignedIds = assignItemIdsFromPrevious({
    items: cachedItems.map((item, ordinal) => ({
      kind: item.kind,
      title: item.title,
      parentFigureTitle: item.parentFigureTitle ?? null,
      panelLabel: item.panelLabel ?? null,
      summary: item.summary,
      canonicalHashInput: item.searchText,
      pageNo: params.pageNo,
      ordinal,
    })),
    unclaimedPrevious: params.unclaimedPrevious,
    hasher: params.hasher,
    idGen: params.idGen,
  })
  const rebuilt: CanonicalItem[] = []
  for (let i = 0; i < cachedItems.length; i += 1) {
    const src = cachedItems[i]
    const cropValid =
      src.cropSha256 && (await params.blobs.exists(params.scope, src.cropSha256))
        ? src.cropSha256
        : params.imageSha256
    rebuilt.push({
      ...src,
      itemId: assignedIds[i],
      itemVersionId: params.idGen.next("itv"),
      pageNo: params.pageNo,
      ordinal: i,
      cropSha256: cropValid,
      cropIsPageFallback: cropValid === params.imageSha256 ? true : src.cropIsPageFallback,
    })
  }
  return rebuilt
}

export async function tryReuseCachedPage(
  params: ReusePageParams,
): Promise<ReusePageResult | null> {
  if (params.force) return null
  const hit = await lookupCachedPage({
    store: params.cacheStore,
    blobs: params.blobs,
    scope: params.scope,
    extractorFingerprint: params.extractorFingerprint,
    renderSha256: params.renderSha256,
  })
  if (!hit) return null
  const items = await rebuildCachedItems(params, hit.page.items)
  const page: CanonicalPage = {
    ...hit.page,
    workspaceId: params.scope.workspaceId,
    documentId: params.documentId,
    documentVersionId: params.documentVersionId,
    pageNo: params.pageNo,
    widthPt: params.widthPt,
    heightPt: params.heightPt,
    hasText: params.hasText,
    textSha256: params.textSha256,
    imageSha256: params.imageSha256,
    renderSha256: params.renderSha256,
    extractorFingerprint: params.extractorFingerprint,
    routePolicyVersion: params.routePolicyVersion,
    items,
  }
  return { hit: true, reusedArtifactId: hit.artifactId, page }
}
