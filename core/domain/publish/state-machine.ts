export type VersionState =
  | "received"
  | "queued"
  | "extracting"
  | "staged"
  | "published"
  | "superseded"
  | "rejected"
  | "failed"

export const ALLOWED_VERSION_TRANSITIONS: Readonly<Record<VersionState, readonly VersionState[]>> = {
  received: ["queued", "rejected"],
  queued: ["extracting", "rejected"],
  extracting: ["staged", "failed"],
  staged: ["published", "staged"],
  published: ["superseded"],
  superseded: ["published"],
  rejected: [],
  failed: [],
}

export class IllegalVersionTransitionError extends Error {
  readonly code = "illegal_version_transition"
  readonly from: VersionState
  readonly to: VersionState

  constructor(from: VersionState, to: VersionState) {
    super(`Illegal document_version state transition: ${from} -> ${to}`)
    this.name = "IllegalVersionTransitionError"
    this.from = from
    this.to = to
  }
}

export function canTransitionVersionState(from: VersionState, to: VersionState): boolean {
  return ALLOWED_VERSION_TRANSITIONS[from].includes(to)
}

export function assertVersionTransition(from: VersionState, to: VersionState): void {
  if (!canTransitionVersionState(from, to)) {
    throw new IllegalVersionTransitionError(from, to)
  }
}
