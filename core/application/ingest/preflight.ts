import { createReadStream, existsSync, rmSync } from "node:fs"

import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import { resolveWorkspaceCaps, type UploadCaps } from "../../domain/ingest/caps"
import type { IngestEstimate } from "../../domain/ingest/estimate"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { LeaseHandle } from "../ports/lease"
import type { SandboxLevel } from "../ports/sandbox"
import { evaluateAutoApproval } from "./approval"
import { inboxFilePath, type InboxItemRecord, type IngestStore, type PreflightFinalizeOutcome } from "./inbox"

export interface PreflightJobPayload {
  readonly inboxItemId: Id<"up">
  readonly pageCount: number
  readonly sandboxLevel: SandboxLevel
  readonly estimate: IngestEstimate
  readonly autoStart?: boolean
}

export interface PreflightJobDeps {
  readonly dataRoot: string
  readonly defaultCaps: UploadCaps
  readonly store: IngestStore
  readonly blobs: BlobStore
  readonly clock: Clock
  readonly withBlobsLease: <T>(ownerId: string, fn: (lease: LeaseHandle) => Promise<T>) => Promise<T>
}

function fileToWebStream(filePath: string): ReadableStream<Uint8Array> {
  const nodeStream = createReadStream(filePath)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: string | Buffer) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
      })
      nodeStream.on("end", () => { controller.close() })
      nodeStream.on("error", (err) => { controller.error(err) })
    },
    cancel() { nodeStream.destroy() },
  })
}

async function loadReadyInboxItem(
  deps: PreflightJobDeps,
  workspaceId: Id<"ws">,
  inboxItemId: Id<"up">,
): Promise<{ readonly item: InboxItemRecord; readonly sha256: string; readonly sizeBytes: number; readonly filePath: string }> {
  const item = await deps.store.getInboxItem(workspaceId, inboxItemId)
  if (!item) {
    throw Object.assign(new Error(`Inbox item ${inboxItemId} not found`), { code: "inbox_item_not_found", retryable: false })
  }
  const filePath = inboxFilePath(deps.dataRoot, inboxItemId)
  if (!item.sha256 || item.sizeBytes === null || !existsSync(filePath)) {
    throw Object.assign(new Error(`Inbox file missing for ${inboxItemId}`), { code: "inbox_file_missing", retryable: false })
  }
  return { item, sha256: item.sha256, sizeBytes: item.sizeBytes, filePath }
}

async function reconcileCommittedInboxItem(params: {
  readonly deps: PreflightJobDeps
  readonly item: InboxItemRecord
  readonly payload: PreflightJobPayload
  readonly filePath: string
}): Promise<PreflightFinalizeOutcome | null> {
  const { deps, item, payload, filePath } = params
  if (item.state === "duplicate") {
    const docId = item.duplicateOfDocumentId ?? item.documentId
    if (!docId) return null
    rmSync(filePath, { force: true })
    return { kind: "duplicate", documentId: docId, inboxState: "duplicate", budgetMicros: null }
  }
  if (!item.documentId || !item.documentVersionId) return null
  const settingsJson = await deps.store.getWorkspaceSettingsJson(item.workspaceId)
  const caps = resolveWorkspaceCaps(deps.defaultCaps, settingsJson)
  const approval = evaluateAutoApproval({
    costMicrosHigh: payload.estimate.costMicrosHigh,
    autoApproveMicros: caps.ingestAutoApproveMicros,
    maxMicrosPerDocument: caps.ingestMaxMicrosPerDocument,
    autoStart: payload.autoStart,
  })
  rmSync(filePath, { force: true })
  return {
    kind: "created",
    documentId: item.documentId,
    documentVersionId: item.documentVersionId,
    inboxState: item.state,
    budgetMicros: item.state === "queued" ? approval.budgetMicros : null,
  }
}

export async function runPreflightJob(
  deps: PreflightJobDeps,
  ctx: { readonly scope: WorkspaceScope; readonly leaseOwner: string },
  payload: PreflightJobPayload,
): Promise<PreflightFinalizeOutcome> {
  const existing = await deps.store.getInboxItem(ctx.scope.workspaceId, payload.inboxItemId)
  if (!existing) {
    throw Object.assign(new Error(`Inbox item ${payload.inboxItemId} not found`), { code: "inbox_item_not_found", retryable: false })
  }
  const filePath = inboxFilePath(deps.dataRoot, payload.inboxItemId)
  const reconciled = await reconcileCommittedInboxItem({ deps, item: existing, payload, filePath })
  if (reconciled) return reconciled

  const ready = await loadReadyInboxItem(deps, ctx.scope.workspaceId, payload.inboxItemId)
  const settingsJson = await deps.store.getWorkspaceSettingsJson(ctx.scope.workspaceId)
  const caps = resolveWorkspaceCaps(deps.defaultCaps, settingsJson)

  await deps.withBlobsLease(ctx.leaseOwner, async (lease) => {
    await deps.blobs.put(ctx.scope, lease, fileToWebStream(ready.filePath), {
      mime: "application/pdf",
      maxBytes: caps.maxUploadBytes,
      expectedSha256: ready.sha256,
    })
  })

  const approval = evaluateAutoApproval({
    costMicrosHigh: payload.estimate.costMicrosHigh,
    autoApproveMicros: caps.ingestAutoApproveMicros,
    maxMicrosPerDocument: caps.ingestMaxMicrosPerDocument,
    autoStart: payload.autoStart,
  })
  const outcome = await deps.store.finalizePreflightInTx(ctx.scope, {
    inboxItemId: payload.inboxItemId,
    sourceId: ready.item.sourceId,
    locator: ready.item.locator,
    sha256: ready.sha256,
    sizeBytes: ready.sizeBytes,
    pageCount: payload.pageCount,
    sandboxLevel: payload.sandboxLevel,
    estimate: payload.estimate,
    autoApprove: approval.shouldStartExtraction,
    budgetMicros: approval.budgetMicros,
    nowIso: deps.clock.now().toISOString(),
  })

  rmSync(ready.filePath, { force: true })
  return outcome
}
