export function maintenanceJobKey(type: string, dueIso: string): string {
  return `${type}:${dueIso}`
}

export function scheduleJobKey(scheduleId: string, nextRunAtIso: string): string {
  return `${scheduleId}:${nextRunAtIso}`
}

export function purgeCompactKey(seq: number): string {
  return `purge.compact:${String(seq)}`
}

export function indexVersionKey(
  indexJobType: string,
  versionId: string,
  publishSeq: number,
): string {
  return `${indexJobType}:${versionId}:${String(publishSeq)}`
}

export function restoreIndexKey(
  indexJobType: string,
  versionId: string,
  restoreAuditId: string,
): string {
  return `${indexJobType}:${versionId}:r${restoreAuditId}`
}

export function manualRetryKey(baseKey: string, retryNumber: number): string {
  return `${baseKey}:r${String(retryNumber)}`
}

export function jobLeaseOwner(jobId: string, attempt: number): string {
  return `${jobId}:${String(attempt)}`
}

export function docLeaseName(workspaceId: string, documentId: string): string {
  return `doc:${workspaceId}:${documentId}`
}

export function indexLeaseName(workspaceId: string, generation: number): string {
  return `index:${workspaceId}:${String(generation)}`
}
