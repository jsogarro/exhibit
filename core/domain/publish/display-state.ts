import type { PageStatus } from "../canonical/page.schema"
import type { VersionState } from "./state-machine"

export type InboxState =
  | "receiving"
  | "hashing"
  | "needs_approval"
  | "queued"
  | "ingesting"
  | "ready"
  | "duplicate"
  | "rejected"
  | "failed"
  | "canceled"
  | "expired"

export type DisplayState =
  | "awaiting_start"
  | "queued"
  | "reading"
  | "needs_review"
  | "searchable"
  | "ready"
  | "ready_with_skips"
  | "failed"
  | "rejected"

export interface DisplayIndexState {
  readonly keywordState: "pending" | "ready" | "failed"
  readonly vectorState: "pending" | "ready" | "failed" | "disabled"
}

export interface DisplayStateInput {
  readonly versionState: VersionState | null
  readonly inboxState?: InboxState | null
  readonly pageStatuses: readonly PageStatus[]
  readonly hasBlockers?: boolean
  readonly indexState?: DisplayIndexState | null
}

const SKIP_PAGE_STATUSES: ReadonlySet<PageStatus> = new Set([
  "partial",
  "refused",
  "skipped",
  "failed",
])

function deriveNullVersionState(inboxState: InboxState | null | undefined): DisplayState {
  if (inboxState === "rejected") return "rejected"
  if (inboxState === "failed") return "failed"
  return "queued"
}

function derivePublishedDisplayState(input: DisplayStateInput): DisplayState {
  if (input.indexState?.keywordState === "ready" && input.indexState.vectorState === "pending") {
    return "searchable"
  }
  const hasSkips = input.pageStatuses.some((status) => SKIP_PAGE_STATUSES.has(status))
  return hasSkips ? "ready_with_skips" : "ready"
}

export function deriveDisplayState(input: DisplayStateInput): DisplayState {
  if (
    input.inboxState === "needs_approval" &&
    (input.versionState === null || input.versionState === "received")
  ) {
    return "awaiting_start"
  }
  if (input.versionState === null) {
    return deriveNullVersionState(input.inboxState)
  }
  switch (input.versionState) {
    case "received":
    case "queued":
      return "queued"
    case "extracting":
      return "reading"
    case "staged":
      return input.hasBlockers ? "needs_review" : "reading"
    case "published":
    case "superseded":
      return derivePublishedDisplayState(input)
    case "failed":
      return "failed"
    case "rejected":
      return "rejected"
  }
}
