export interface LiveAnnouncement {
  readonly text: string
  readonly seq: number
}

export interface LiveProgressInput {
  readonly key: string
  readonly done: number
  readonly total: number
  readonly text: string
}

export interface LiveLog {
  readonly announce: (text: string) => void
  readonly announceProgress: (input: LiveProgressInput) => void
  readonly resetProgress: (key: string) => void
}

export function createLiveLog(emit: (entry: LiveAnnouncement) => void): LiveLog {
  let seq = 0
  const lastBucketByKey = new Map<string, number>()

  function announce(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    seq += 1
    emit({ text: trimmed, seq })
  }

  function announceProgress(input: LiveProgressInput): void {
    if (input.total <= 0) return
    const pct = Math.max(0, Math.min(100, Math.floor((input.done / input.total) * 100)))
    const bucket = Math.floor(pct / 10) * 10
    if (bucket === 0) return
    const prev = lastBucketByKey.get(input.key) ?? 0
    if (bucket <= prev) return
    lastBucketByKey.set(input.key, bucket)
    announce(input.text)
  }

  function resetProgress(key: string): void {
    lastBucketByKey.delete(key)
  }

  return { announce, announceProgress, resetProgress }
}
