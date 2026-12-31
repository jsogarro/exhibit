export const IMAGE_WEIGHT = 0
export const BM25_WEIGHT = 1
export const RRF_K = 60
export const QUERY_TOP_K = 60
export const MAX_RESULTS = 20

export interface FusedEntry<T extends number | string> {
  readonly id: T
  readonly score: number
}

function accumulateListScores<T extends number | string>(
  scores: Map<T, { score: number; firstSeen: number }>,
  params: { readonly list: readonly T[]; readonly weight: number; readonly k: number; readonly startSeenIndex: number },
): number {
  const seenInList = new Set<T>()
  let seenIndex = params.startSeenIndex
  for (let rankIndex = 0; rankIndex < params.list.length; rankIndex += 1) {
    const id = params.list[rankIndex]
    if (seenInList.has(id)) continue
    seenInList.add(id)
    const contrib = params.weight / (params.k + rankIndex + 1)
    const current = scores.get(id)
    if (current) {
      current.score += contrib
    } else {
      scores.set(id, { score: contrib, firstSeen: seenIndex })
      seenIndex += 1
    }
  }
  return seenIndex
}

export function fuseWithScores<T extends number | string>(
  lists: readonly (readonly T[])[],
  k = RRF_K,
  weights?: readonly number[],
): FusedEntry<T>[] {
  const scores = new Map<T, { score: number; firstSeen: number }>()
  let seenIndex = 0

  for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
    const weight = weights ? (weights[listIndex] ?? 0) : 1
    if (weight > 0) {
      seenIndex = accumulateListScores(scores, { list: lists[listIndex], weight, k, startSeenIndex: seenIndex })
    }
  }

  return Array.from(scores.entries())
    .toSorted(([, a], [, b]) => (b.score === a.score ? a.firstSeen - b.firstSeen : b.score - a.score))
    .map(([id, entry]) => ({ id, score: entry.score }))
}

export function fuse<T extends number | string>(
  lists: readonly (readonly T[])[],
  k = RRF_K,
  weights?: readonly number[],
): T[] {
  return fuseWithScores(lists, k, weights).map((entry) => entry.id)
}

export function groupBySource<T extends { readonly sourceKey: string }>(
  rows: readonly T[],
): { readonly sourceKey: string; readonly rows: T[] }[] {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const bucket = groups.get(row.sourceKey)
    if (bucket) {
      bucket.push(row)
    } else {
      groups.set(row.sourceKey, [row])
    }
  }
  return Array.from(groups.entries()).map(([sourceKey, groupRows]) => ({
    sourceKey,
    rows: groupRows,
  }))
}
