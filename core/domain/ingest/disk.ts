export interface InFlightReservation {
  readonly reservedBytes: number
  readonly writtenBytes: number
}

export function computeUploadDiskNeed(declaredBytes: number, minFreeBytes: number): number {
  return Math.max(minFreeBytes, 3 * declaredBytes)
}

export function computePreflightReservationBytes(
  sizeBytes: number,
  pageCount: number,
  renderBytesPerPage: number,
): number {
  return 3 * sizeBytes + pageCount * renderBytesPerPage
}

export function computeRemainingReservedBytes(reservedBytes: number, writtenBytes: number): number {
  return Math.max(0, reservedBytes - writtenBytes)
}

export function computeTotalInFlightReserved(items: readonly InFlightReservation[]): number {
  let total = 0
  for (const item of items) {
    total += computeRemainingReservedBytes(item.reservedBytes, item.writtenBytes)
  }
  return total
}

export function hasEnoughDiskForReservation(params: {
  readonly freeBytes: number
  readonly inFlightReserved: number
  readonly needBytes: number
  readonly minFreeBytes: number
}): boolean {
  const effectiveFree = params.freeBytes - params.inFlightReserved
  const threshold = Math.max(params.minFreeBytes, params.needBytes)
  return effectiveFree >= threshold
}
