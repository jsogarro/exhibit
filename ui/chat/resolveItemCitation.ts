import type { RefObject } from "react"

import type { ApiClient } from "../api/client"
import type {
  BrowseItemsResponse,
  ChatItemRef,
  ConversationDetail,
  ExhibitCard,
  PinnedSource,
} from "./types"
import { openVersionedLightbox } from "./useChatUrl"

const MAX_ITEM_PAGES = 25

interface ResolvedResolution {
  readonly status: "resolved"
  readonly itemId: string
}

interface LookupResolution {
  readonly status: "lookup"
  readonly pinnedSource: PinnedSource
}

interface AbortedResolution {
  readonly status: "aborted"
}

interface UnavailableResolution {
  readonly status: "unavailable"
}

export type SyncItemResolution = ResolvedResolution | LookupResolution | UnavailableResolution
export type AsyncItemResolution = ResolvedResolution | AbortedResolution | UnavailableResolution

const UNAVAILABLE: UnavailableResolution = { status: "unavailable" }
const ABORTED: AbortedResolution = { status: "aborted" }

function resolved(itemId: string): ResolvedResolution {
  return { status: "resolved", itemId }
}

interface ItemIdentityCandidate {
  readonly itemVersionId: string
  readonly documentVersionId: string
  readonly documentId: string
}

interface AsyncOpenGuard {
  readonly openSeq: number
  readonly startedThreadId: string | null
  readonly startedThreadSeq: number
  readonly controller: AbortController
  readonly itemOpenSeqRef: RefObject<number>
  readonly activeThreadIdRef: RefObject<string | null>
  readonly threadSeqRef: RefObject<number>
}

export interface OpenItemCitationParams {
  readonly ref: ChatItemRef
  readonly trigger: HTMLElement | null
  readonly client: ApiClient
  readonly activeThread: ConversationDetail | null
  readonly itemOpenSeqRef: RefObject<number>
  readonly activeThreadIdRef: RefObject<string | null>
  readonly threadSeqRef: RefObject<number>
  readonly onStartAbort: (controller: AbortController) => void
  readonly onUnavailable: () => void
}

function listThreadExhibits(thread: ConversationDetail): ExhibitCard[] {
  const cards: ExhibitCard[] = []
  for (const turn of thread.turns) {
    cards.push(...turn.exhibits)
    if (turn.answer?.exhibits) cards.push(...turn.answer.exhibits)
  }
  return cards
}

function matchesItemVersion(
  candidate: ItemIdentityCandidate,
  ref: ChatItemRef,
  documentId: string,
): boolean {
  return (
    candidate.itemVersionId === ref.itemVersionId &&
    candidate.documentVersionId === ref.documentVersionId &&
    candidate.documentId === documentId
  )
}

export function resolveItemCitationSync(
  ref: ChatItemRef,
  thread: ConversationDetail | null,
): SyncItemResolution {
  if (!thread) return UNAVAILABLE
  const pinnedSource = thread.sources.find(
    (src) => src.documentVersionId === ref.documentVersionId && src.status === "valid",
  )
  if (!pinnedSource) return UNAVAILABLE

  const match = listThreadExhibits(thread).find((card) =>
    matchesItemVersion(card, ref, pinnedSource.documentId),
  )
  if (!match) return { status: "lookup", pinnedSource }
  if (match.inTrash || !match.actions.canOpenSource) return UNAVAILABLE
  return resolved(match.itemId)
}

function buildPinnedItemsUrl(documentId: string, cursor: string | null): string {
  const params = new URLSearchParams({ documentId, limit: "100" })
  if (cursor) params.set("cursor", cursor)
  return `/v1/items?${params.toString()}`
}

function nextPageCursor(
  page: BrowseItemsResponse["page"],
  seenCursors: ReadonlySet<string>,
): string | null {
  if (!page.hasMore || !page.nextCursor || seenCursors.has(page.nextCursor)) return null
  return page.nextCursor
}

function isAbortFailure(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return err instanceof Error && err.name === "AbortError"
}

function isOpenRequestStale(guard: AsyncOpenGuard): boolean {
  return (
    guard.controller.signal.aborted ||
    guard.openSeq !== guard.itemOpenSeqRef.current ||
    guard.activeThreadIdRef.current !== guard.startedThreadId ||
    guard.threadSeqRef.current !== guard.startedThreadSeq
  )
}

async function scanPinnedItemPages(params: {
  readonly ref: ChatItemRef
  readonly pinnedSource: PinnedSource
  readonly client: ApiClient
  readonly signal?: AbortSignal
}): Promise<AsyncItemResolution> {
  const { ref, pinnedSource, client, signal } = params
  let cursor: string | null = null
  const seenCursors = new Set<string>()

  for (let pageIndex = 0; pageIndex < MAX_ITEM_PAGES; pageIndex += 1) {
    if (signal?.aborted) return ABORTED
    const url = buildPinnedItemsUrl(pinnedSource.documentId, cursor)
    const res = await client.requestJson<BrowseItemsResponse>(url, { signal })
    const hit = res.data.data.find((item) => matchesItemVersion(item, ref, pinnedSource.documentId))
    if (hit) return resolved(hit.itemId)
    const nextCursor = nextPageCursor(res.data.page, seenCursors)
    if (!nextCursor) return UNAVAILABLE
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  return UNAVAILABLE
}

export async function lookupPinnedItemId(params: {
  readonly ref: ChatItemRef
  readonly pinnedSource: PinnedSource
  readonly client: ApiClient
  readonly signal?: AbortSignal
}): Promise<AsyncItemResolution> {
  try {
    return await scanPinnedItemPages(params)
  } catch (err) {
    return isAbortFailure(err, params.signal) ? ABORTED : UNAVAILABLE
  }
}

export function openPinnedItemCitation(params: OpenItemCitationParams): void {
  const syncResult = resolveItemCitationSync(params.ref, params.activeThread)
  if ("itemId" in syncResult) {
    openVersionedLightbox({ itemId: syncResult.itemId, itemVersionId: params.ref.itemVersionId, view: "page", trigger: params.trigger })
    return
  }
  if (!("pinnedSource" in syncResult)) {
    params.onUnavailable()
    return
  }
  const controller = new AbortController()
  params.onStartAbort(controller)
  const guard: AsyncOpenGuard = {
    openSeq: params.itemOpenSeqRef.current,
    startedThreadId: params.activeThreadIdRef.current,
    startedThreadSeq: params.threadSeqRef.current,
    controller,
    itemOpenSeqRef: params.itemOpenSeqRef,
    activeThreadIdRef: params.activeThreadIdRef,
    threadSeqRef: params.threadSeqRef,
  }
  void lookupPinnedItemId({
    ref: params.ref,
    pinnedSource: syncResult.pinnedSource,
    client: params.client,
    signal: controller.signal,
  }).then((result) => {
    if (isOpenRequestStale(guard) || result.status === "aborted") return
    if ("itemId" in result) {
      openVersionedLightbox({ itemId: result.itemId, itemVersionId: params.ref.itemVersionId, view: "page", trigger: params.trigger })
      return
    }
    params.onUnavailable()
  })
}
