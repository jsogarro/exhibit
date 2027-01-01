import type { JobEventInput, JobResult, JobRow } from "../core/application/ports/jobs"
import type { Services } from "../core/compose"

export interface WorkerJobContext {
  readonly job: JobRow
  readonly attempt: number
  readonly workerId?: string
  readonly leaseOwner: string
  readonly signal: AbortSignal
  readonly emit: (event: JobEventInput) => Promise<void>
  readonly services: Services
}

export type WorkerJobHandler<P = unknown> = (
  ctx: WorkerJobContext,
  payload: P,
) => Promise<JobResult>

export interface HandlerRegistry {
  register<P = unknown>(type: string, handler: WorkerJobHandler<P>): void
  get(type: string): WorkerJobHandler | undefined
  types(): readonly string[]
}

export function jobAttemptOwner(jobId: string, attempt: number): string {
  return `${jobId}:${String(attempt)}`
}

export function createHandlerRegistry(): HandlerRegistry {
  const map = new Map<string, WorkerJobHandler>()
  return {
    register<P = unknown>(type: string, handler: WorkerJobHandler<P>): void {
      map.set(type, handler as WorkerJobHandler)
    },
    get(type: string): WorkerJobHandler | undefined {
      return map.get(type)
    },
    types(): readonly string[] {
      return Array.from(map.keys())
    },
  }
}

export function registerMaintenanceHandlers(registry: HandlerRegistry): void {
  registry.register("blobs.gc", async (ctx) => ctx.services.blobsGc.run(ctx.leaseOwner))
  registry.register("retention.sweep", async (ctx) => ctx.services.retention.sweep())
  registry.register("ingest.preflight", async (ctx, payload) => {
    if (ctx.services.stage1) {
      return ctx.services.stage1.runPreflight(
        {
          workspaceId: ctx.job.workspaceId,
          jobId: ctx.job.id,
          attempt: ctx.attempt,
          leaseOwner: ctx.leaseOwner,
          signal: ctx.signal,
        },
        payload as Parameters<NonNullable<Services["stage1"]>["runPreflight"]>[1],
      )
    }
    if (!ctx.services.ingest) throw new Error("Ingest service unavailable")
    return ctx.services.ingest.runPreflightJob(
      { workspaceId: ctx.job.workspaceId, leaseOwner: ctx.leaseOwner, requestId: ctx.job.id },
      payload as Parameters<NonNullable<Services["ingest"]>["runPreflightJob"]>[1],
    )
  })
  registry.register("ingest.extract_version", async (ctx, payload) => {
    if (!ctx.services.stage1) throw new Error("Stage1 service unavailable")
    const typedPayload = payload as Parameters<NonNullable<Services["stage1"]>["runExtractVersion"]>[1]
    return ctx.services.stage1.runExtractVersion(
      {
        workspaceId: ctx.job.workspaceId,
        jobId: ctx.job.id,
        attempt: ctx.attempt,
        leaseOwner: ctx.leaseOwner,
        signal: ctx.signal,
        onProgress: ({ done, total }) =>
          ctx.emit({
            stage: "job.progress",
            detail: { done, total, unit: "pages", documentId: typedPayload.documentId, versionId: typedPayload.documentVersionId },
          }),
        onWarning: ({ page, code }) =>
          ctx.emit({
            stage: "job.warning",
            detail: { page, code, documentId: typedPayload.documentId, versionId: typedPayload.documentVersionId },
          }),
      },
      typedPayload,
    )
  })
  registry.register("ingest.extract_pages", async (ctx, payload) => {
    if (!ctx.services.stage1) throw new Error("Stage1 service unavailable")
    const typedPayload = payload as Parameters<NonNullable<Services["stage1"]>["runExtractPages"]>[1]
    return ctx.services.stage1.runExtractPages(
      {
        workspaceId: ctx.job.workspaceId,
        jobId: ctx.job.id,
        attempt: ctx.attempt,
        leaseOwner: ctx.leaseOwner,
        signal: ctx.signal,
        onProgress: ({ done, total }) =>
          ctx.emit({
            stage: "job.progress",
            detail: { done, total, unit: "pages", documentId: typedPayload.documentId, versionId: typedPayload.documentVersionId },
          }),
        onWarning: ({ page, code }) =>
          ctx.emit({
            stage: "job.warning",
            detail: { page, code, documentId: typedPayload.documentId, versionId: typedPayload.documentVersionId },
          }),
      },
      typedPayload,
    )
  })
  registry.register("ingest.publish_version", async (ctx, payload) => {
    if (!ctx.services.stage1) throw new Error("Stage1 service unavailable")
    return ctx.services.stage1.runPublishVersion(
      {
        workspaceId: ctx.job.workspaceId,
        jobId: ctx.job.id,
        attempt: ctx.attempt,
        leaseOwner: ctx.leaseOwner,
        signal: ctx.signal,
      },
      payload as Parameters<NonNullable<Services["stage1"]>["runPublishVersion"]>[1],
    )
  })
  registry.register("source.sync", async (ctx, payload) => {
    if (!ctx.services.ingest) throw new Error("Ingest service unavailable")
    return ctx.services.ingest.runSourceSyncJob(
      { workspaceId: ctx.job.workspaceId, requestId: ctx.job.id },
      payload as Parameters<NonNullable<Services["ingest"]>["runSourceSyncJob"]>[1],
    )
  })
  registry.register("upload.gc", async (ctx) => {
    if (!ctx.services.ingest) throw new Error("Ingest service unavailable")
    return ctx.services.ingest.runUploadGc()
  })
  const INDEX_UNAVAILABLE = "Index service unavailable"
  registry.register("index.keyword", async (ctx, payload) => {
    if (!ctx.services.index) throw new Error(INDEX_UNAVAILABLE)
    const p = payload as { readonly documentVersionId: Parameters<NonNullable<Services["index"]>["indexKeywordForVersion"]>[1] }
    return ctx.services.index.indexKeywordForVersion(
      { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
      p.documentVersionId,
      { signal: ctx.signal },
    )
  })
  registry.register("index.vectors", async (ctx, payload) => {
    if (!ctx.services.index) throw new Error(INDEX_UNAVAILABLE)
    const p = payload as { readonly documentVersionId: Parameters<NonNullable<Services["index"]>["indexVectorsForVersion"]>[1] }
    return ctx.services.index.indexVectorsForVersion(
      { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
      p.documentVersionId,
      { signal: ctx.signal },
    )
  })
  registry.register("index.images", async (ctx, payload) => {
    if (!ctx.services.index) throw new Error(INDEX_UNAVAILABLE)
    const p = payload as { readonly documentVersionId: Parameters<NonNullable<Services["index"]>["indexImagesForVersion"]>[1] }
    return ctx.services.index.indexImagesForVersion(
      { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
      p.documentVersionId,
    )
  })
  registry.register("index.retire", async (ctx, payload) => {
    if (!ctx.services.index) throw new Error(INDEX_UNAVAILABLE)
    const p = payload as { readonly documentVersionId: Parameters<NonNullable<Services["index"]>["retireVersionDocs"]>[1] }
    return ctx.services.index.retireVersionDocs(
      { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
      p.documentVersionId,
    )
  })
  registry.register("index.reconcile", async (ctx) => {
    if (!ctx.services.index) throw new Error(INDEX_UNAVAILABLE)
    return ctx.services.index.reconcile({
      workspaceId: ctx.job.workspaceId,
      actor: { kind: "system", component: "worker" },
      requestId: ctx.job.id,
    })
  })
  registry.register("rebuild", async (ctx) => {
    if (!ctx.services.index) throw new Error(INDEX_UNAVAILABLE)
    return ctx.services.index.rebuildGeneration(
      { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
      { signal: ctx.signal },
    )
  })
  registry.register("deletion.purge", async (ctx, payload) => {
    if (!ctx.services.deletion) throw new Error("Deletion service unavailable")
    const p = payload as { readonly documentId: Parameters<NonNullable<Services["deletion"]>["purgeDocument"]>[0]["documentId"]; readonly deletedBy?: string | null }
    return ctx.services.deletion.purgeDocument({
      workspaceId: ctx.job.workspaceId,
      documentId: p.documentId,
      ownerId: ctx.leaseOwner,
      deletedBy: p.deletedBy ?? null,
    })
  })
  registry.register("purge.compact", async (ctx) => {
    if (!ctx.services.deletion) throw new Error("Deletion service unavailable")
    return ctx.services.deletion.runCompact({
      ownerId: ctx.leaseOwner,
      compactJobId: ctx.job.id,
    })
  })
  registry.register("asset.variants", async (ctx, payload) => {
    if (!ctx.services.assets) throw new Error("Assets service unavailable")
    const p = payload as { readonly documentVersionId: Parameters<NonNullable<Services["assets"]>["buildAssetVariants"]>[1] }
    return ctx.services.assets.buildAssetVariants(
      { workspaceId: ctx.job.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.job.id },
      p.documentVersionId,
      ctx.leaseOwner,
    )
  })
  registry.register("export.render", async (ctx, payload) => {
    if (!ctx.services.exports) throw new Error("Exports service unavailable")
    const p = payload as { readonly exportId: Parameters<NonNullable<Services["exports"]>["runRenderJob"]>[0]["exportId"] }
    return ctx.services.exports.runRenderJob({
      workspaceId: ctx.job.workspaceId,
      exportId: p.exportId,
      ownerId: ctx.leaseOwner,
    })
  })
  registry.register<Parameters<NonNullable<Services["asks"]>["run"]>[1]>("ask.run", async (ctx, payload) => {
    if (!ctx.services.asks) throw new Error("Ask service unavailable")
    const outcome = await ctx.services.asks.run(
      {
        workspaceId: ctx.job.workspaceId,
        jobId: ctx.job.id,
        signal: ctx.signal,
        ...(ctx.workerId ? { lease: { workerId: ctx.workerId, attempt: ctx.attempt } } : {}),
      },
      payload,
    )
    return outcome?.status ? { askId: payload.askId, status: outcome.status } : { askId: payload.askId }
  })
  registry.register<Parameters<NonNullable<Services["dashboards"]>["run"]>[1]>("dashboard.generate", async (ctx, payload) => {
    const dashboards = ctx.services.dashboards
    if (!dashboards) throw new Error("Dashboard service unavailable")
    return dashboards.run({ jobId: ctx.job.id, workspaceId: ctx.job.workspaceId, signal: ctx.signal }, payload)
  })
}
