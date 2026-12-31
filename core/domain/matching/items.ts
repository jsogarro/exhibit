import type { Hasher, Id } from "../ids"

export interface MatchableItemData {
  readonly kind: "chart" | "table"
  readonly title: string
  readonly parentFigureTitle?: string | null
  readonly panelLabel?: string | null
  readonly summary?: string
  readonly keyFigures?: readonly string[]
  readonly canonicalHashInput?: string
}

export interface PreviousItemRef extends MatchableItemData {
  readonly itemId: Id<"itm">
  readonly pageNo: number
  readonly ordinal: number
}

export interface IncomingItemCandidate extends MatchableItemData {
  readonly pageNo: number
  readonly ordinal: number
}

export interface MatchedItemAssignment {
  readonly candidateIndex: number
  readonly itemId: Id<"itm">
  readonly matched: boolean
  readonly identityKey: string
}

export interface ExactMatchResult {
  readonly assignments: readonly MatchedItemAssignment[]
  readonly retiredItemIds: readonly Id<"itm">[]
}

export function normalizeTitleFingerprint(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

export function canonicalDataHash(item: MatchableItemData, hasher: Hasher): string {
  if (item.canonicalHashInput !== undefined) {
    return hasher.sha256(item.canonicalHashInput)
  }
  const normalizedFigures = (item.keyFigures ?? []).map((f) => f.trim()).filter((f) => f.length > 0)
  const payload = JSON.stringify({
    kind: item.kind,
    title: normalizeTitleFingerprint(item.title),
    keyFigures: normalizedFigures,
    summary: normalizedFigures.length === 0 ? (item.summary ?? "").replace(/\s+/g, " ").trim() : "",
  })
  return hasher.sha256(payload)
}

export function itemIdentityKey(item: MatchableItemData, hasher: Hasher): string {
  const fp = normalizeTitleFingerprint(item.title)
  const parentFp = item.parentFigureTitle ? normalizeTitleFingerprint(item.parentFigureTitle) : ""
  const panelFp = item.panelLabel ? normalizeTitleFingerprint(item.panelLabel) : ""
  const dataHash = canonicalDataHash(item, hasher)
  if (parentFp || panelFp) {
    return `${fp}|${item.kind}|${parentFp}|${panelFp}|${dataHash}`
  }
  return `${fp}|${item.kind}|${dataHash}`
}

function compareByPosition(
  a: { readonly pageNo: number; readonly ordinal: number; readonly key: string },
  b: { readonly pageNo: number; readonly ordinal: number; readonly key: string },
): number {
  if (a.key !== b.key) return a.key.localeCompare(b.key)
  if (a.pageNo !== b.pageNo) return a.pageNo - b.pageNo
  return a.ordinal - b.ordinal
}

interface IndexedPrev {
  readonly itemId: Id<"itm">
  readonly pageNo: number
  readonly ordinal: number
  readonly key: string
}

function buildPreviousBuckets(
  previous: readonly PreviousItemRef[],
  hasher: Hasher,
): { readonly sortedPrev: readonly IndexedPrev[]; readonly prevByKey: Map<string, IndexedPrev[]> } {
  const sortedPrev = previous
    .map((p) => ({ itemId: p.itemId, pageNo: p.pageNo, ordinal: p.ordinal, key: itemIdentityKey(p, hasher) }))
    .toSorted((a, b) => compareByPosition(a, b) || a.itemId.localeCompare(b.itemId))
  const prevByKey = new Map<string, IndexedPrev[]>()
  for (const entry of sortedPrev) {
    const bucket = prevByKey.get(entry.key) ?? []
    bucket.push(entry)
    prevByKey.set(entry.key, bucket)
  }
  return { sortedPrev, prevByKey }
}

export function matchItemsExact(params: {
  readonly previous: readonly PreviousItemRef[]
  readonly incoming: readonly IncomingItemCandidate[]
  readonly hasher: Hasher
  readonly allocateItemId: () => Id<"itm">
}): ExactMatchResult {
  const { previous, incoming, hasher, allocateItemId } = params
  const { sortedPrev, prevByKey } = buildPreviousBuckets(previous, hasher)
  const indexedIncoming = incoming
    .map((item, candidateIndex) => ({
      candidateIndex,
      pageNo: item.pageNo,
      ordinal: item.ordinal,
      key: itemIdentityKey(item, hasher),
    }))
    .toSorted(compareByPosition)

  const assignmentsByIdx: MatchedItemAssignment[] = Array.from({ length: incoming.length })
  const matchedPrevIds = new Set<Id<"itm">>()

  for (const inc of indexedIncoming) {
    const bucket = prevByKey.get(inc.key)
    const matchedPrev = bucket && bucket.length > 0 ? bucket.shift() : undefined
    if (matchedPrev) matchedPrevIds.add(matchedPrev.itemId)
    assignmentsByIdx[inc.candidateIndex] = {
      candidateIndex: inc.candidateIndex,
      itemId: matchedPrev ? matchedPrev.itemId : allocateItemId(),
      matched: Boolean(matchedPrev),
      identityKey: inc.key,
    }
  }

  const retiredItemIds = sortedPrev
    .filter((p) => !matchedPrevIds.has(p.itemId))
    .map((p) => p.itemId)
    .toSorted()
  return { assignments: assignmentsByIdx, retiredItemIds }
}
