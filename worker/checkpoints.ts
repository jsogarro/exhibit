export interface CheckpointTracker {
  markWaitingForBlobs(jobId: string): void
  unmarkWaitingForBlobs(jobId: string): void
  markParkedForCompaction(jobId: string): void
  unmarkParkedForCompaction(jobId: string): void
  isJobStoppedAtCheckpoint(jobId: string): boolean
  listStoppedJobIds(): readonly string[]
}

export function createCheckpointTracker(): CheckpointTracker {
  const waitingForBlobs = new Set<string>()
  const parkedForCompaction = new Set<string>()

  return {
    markWaitingForBlobs(jobId) {
      waitingForBlobs.add(jobId)
    },
    unmarkWaitingForBlobs(jobId) {
      waitingForBlobs.delete(jobId)
    },
    markParkedForCompaction(jobId) {
      parkedForCompaction.add(jobId)
    },
    unmarkParkedForCompaction(jobId) {
      parkedForCompaction.delete(jobId)
    },
    isJobStoppedAtCheckpoint(jobId) {
      return waitingForBlobs.has(jobId) || parkedForCompaction.has(jobId)
    },
    listStoppedJobIds() {
      return Array.from(new Set([...waitingForBlobs, ...parkedForCompaction]))
    },
  }
}
