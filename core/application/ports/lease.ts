export interface LeaseHandle {
  readonly name: string
  readonly ownerId: string
  readonly epoch: number
  readonly expiresAt: string
}

export class LeaseHeldError extends Error {
  readonly code = "lease_held"
  constructor(name: string) {
    super(`Lease "${name}" is currently held`)
    this.name = "LeaseHeldError"
  }
}

export class LeaseLostError extends Error {
  readonly code = "lease_lost"
  constructor(name: string, expectedEpoch: number) {
    super(`Lease "${name}" lost (expected epoch ${String(expectedEpoch)})`)
    this.name = "LeaseLostError"
  }
}

export class LeaseRequiredError extends Error {
  readonly code = "lease_required"
  constructor(operation: string) {
    super(`Operation "${operation}" requires an active blobs lease`)
    this.name = "LeaseRequiredError"
  }
}

export interface LeaseStore {
  acquire(name: string, ownerId: string, ttlMs: number): Promise<LeaseHandle | null>
  renew(name: string, ownerId: string, epoch: number, ttlMs: number): Promise<boolean>
  release(name: string, ownerId: string, epoch: number): Promise<void>
}
