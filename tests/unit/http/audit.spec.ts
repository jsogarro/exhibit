import { describe, expect, it } from "vitest"
import { z } from "zod"

import { assertIdsOnlyDetails } from "../../../core/application/audit"
import { toWorkspaceScope, type Principal } from "../../../core/application/local/principal"
import { createSseHub } from "../../../core/application/local/sse-hub"
import type { AuditEventInput, WorkspaceScope } from "../../../core/application/ports/catalog"
import { classifyRoute, route } from "../../../http/route"
import { V1_ROUTES } from "../../../http/routes"
import type { ConversationService } from "../../../core/application/chat/conversations"
import type { DashboardService } from "../../../core/application/dashboards/generate"

describe("http/audit", () => {
  it("AC-17: every mutating registry route declares an audit action and its service writes exactly one event", async () => {
    // Compile-time check: non-GET route without readOnly: true must declare audit
    // @ts-expect-error non-GET mutating route without audit must fail type-check
    const invalidMutating = route({
      method: "POST",
      path: "/v1/_test/no-audit",
      operationId: "noAudit",
      permission: "job:write",
      scope: "write",
      rateClass: "write",
      response: z.object({ ok: z.boolean() }),
      handler: () => Promise.resolve({ body: { ok: true } }),
    })
    expect(invalidMutating).toBeDefined()

    // Runtime check: classify every route in V1_ROUTES
    const mutatingRoutes = V1_ROUTES.filter((r) => classifyRoute(r) === "mutating")
    expect(mutatingRoutes.length).toBeGreaterThan(0)

    const principal = {
      kind: "user" as const,
      userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      role: "owner" as const,
      via: "local" as const,
    }

    for (const def of mutatingRoutes) {
      expect(typeof def.audit).toBe("string")
      expect((def.audit ?? "").trim().length).toBeGreaterThan(0)

      const recorded: { readonly scope: WorkspaceScope; readonly event: AuditEventInput }[] = []
      const fakeAudit = {
        append: (scope: WorkspaceScope, event: AuditEventInput) => {
          recorded.push({ scope, event })
          return Promise.resolve()
        },
      }
      const askId = "ask_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
      const noteMutation = async (p: Principal, action: string, requestId: string) => {
        const targetType = action.split(".")[0]
        await fakeAudit.append(toWorkspaceScope(p,requestId),{action,targetType,targetId:principal.userId,detailsJson:"{}"})
        return {body:{id:"col_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const}}
      }
      const fakeServices = {
        collections: {
          list: () => ({data:[],page:{hasMore:false,nextCursor:null}}),
          get: () => null,
          create: (p:Principal,_input:unknown,requestId:string) => noteMutation(p,"collection.create",requestId),
          change: (p:Principal,input:{patch:unknown;requestId:string}) => noteMutation(p,input.patch ? "collection.update" : "collection.delete",input.requestId),
          add: (p:Principal,input:{requestId:string}) => noteMutation(p,"collection.add",input.requestId),
          remove: (p:Principal,input:{requestId:string}) => noteMutation(p,"collection.remove",input.requestId),
        },
        comments: {
          list: () => ({data:[],page:{hasMore:false,nextCursor:null}}),
          create: (p:Principal,input:{requestId:string}) => noteMutation(p,"comment.create",input.requestId),
          change: (p:Principal,input:{action:string;requestId:string}) => noteMutation(p,"comment."+input.action,input.requestId),
        },
        asks: {
          start: async (p: Principal, _input: unknown, ctx: { requestId: string }) => {
            await fakeAudit.append(toWorkspaceScope(p, ctx.requestId), {
              action: "ask.create", targetType: "ask", targetId: askId, detailsJson: JSON.stringify({ askId }),
            })
            return { id: askId, state: "queued" as const }
          },
          remove: async (p: Principal, id: string, requestId: string) => {
            await fakeAudit.append(toWorkspaceScope(p, requestId), {
              action: "ask.delete", targetType: "ask", targetId: id, detailsJson: JSON.stringify({ askId: id }),
            })
            return true
          },
          get: () => null,
          list: () => ({ data: [], page: { hasMore: false, nextCursor: null } }),
          watch: () => null,
          streamJob: () => { throw new Error("unused") },
          cancelDisconnected: () => Promise.reject(new Error("unused")),
          run: () => Promise.reject(new Error("unused")),
          close: () => { throw new Error("unused") },
        },
        firstStart: () =>
          Promise.resolve({
            userId: principal.userId,
            workspaceId: principal.workspaceId,
            created: false,
          }),
        retention: {
          sweep: () =>
            Promise.resolve({
              deleted: {
                jobs: 0,
                jobEvents: 0,
                idempotencyKeys: 0,
                auditEvents: 0,
                preMigrateBackups: 0,
              },
            }),
        },
        blobsGc: { run: () => Promise.reject(new Error("unused")) },
        health: () => Promise.resolve({ ok: true, schemaVersion: 1, corpusId: "c1" }),
        local: {
          getPrincipalView: () =>
            Promise.resolve({
              user: { id: principal.userId, displayName: "Local Owner" },
              workspace: { id: principal.workspaceId, slug: "default", name: "Default" },
              role: "owner" as const,
              via: "local" as const,
              capabilities: { speech: { stt: false, tts: false } },
            }),
        },
        jobs: {
          list: () => Promise.resolve({ data: [], page: { nextCursor: null, hasMore: false } }),
          get: () => Promise.resolve(null),
          cancel: async (
            _p: Principal,
            id: `job_${string}`,
            ctx: { readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "job", targetId: id, detailsJson: JSON.stringify({ jobId: id }) },
            )
            return {
              status: "canceled" as const,
              job: {
                id,
                type: "test",
                state: "canceled" as const,
                attempts: 0,
                maxAttempts: 5,
                cancelRequestedAt: "2026-12-24T00:00:00.000Z",
                createdAt: "2026-12-24T00:00:00.000Z",
                updatedAt: "2026-12-24T00:00:00.000Z",
                finishedAt: "2026-12-24T00:00:00.000Z",
                progress: null,
                error: null,
              },
            }
          },
          events: () => Promise.resolve([]),
        },
        ingest: {
          store: {} as never,
          createUpload: async (_p: Principal, _in: unknown, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "inbox_item", targetId: "up_01ARZ3NDEKTSV4RRFFQ69G5FAV", detailsJson: JSON.stringify({ inboxItemId: "up_01ARZ3NDEKTSV4RRFFQ69G5FAV" }) },
            )
            return { id: "up_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, batchId: "upb_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, uploadUrl: "/v1/uploads/up_01ARZ3NDEKTSV4RRFFQ69G5FAV/content", method: "PUT" as const, expiresAt: "2026-12-25T00:00:00.000Z" }
          },
          uploadContent: async (_p: Principal, input: { readonly inboxItemId: `up_${string}` }, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "inbox_item", targetId: input.inboxItemId, detailsJson: JSON.stringify({ inboxItemId: input.inboxItemId }) },
            )
            return { id: input.inboxItemId, sha256: "a".repeat(64), sizeBytes: 10, state: "hashing" as const }
          },
          completeUpload: async (_p: Principal, input: { readonly inboxItemId: `up_${string}` }, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "inbox_item", targetId: input.inboxItemId, detailsJson: JSON.stringify({ inboxItemId: input.inboxItemId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" }) },
            )
            return { inboxItemId: input.inboxItemId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, duplicate: false as const, estimate: { pages: 1, calls: 2, costMicrosLow: 100, costMicrosHigh: 200, lowUsd: 0.0001, highUsd: 0.0002, densityVersion: "placeholder-v1", placeholder: true } }
          },
          getUpload: () => Promise.resolve(null),
          approveDocumentVersion: async (_p: Principal, input: { readonly documentId: `doc_${string}`; readonly versionId: `dv_${string}` }, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "document_version", targetId: input.versionId, detailsJson: JSON.stringify({ documentId: input.documentId, documentVersionId: input.versionId }) },
            )
            return { documentId: input.documentId, versionId: input.versionId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, budgetMicros: 1250, state: "queued" as const }
          },
          listSources: () => Promise.resolve([]),
          createFolderSource: async (_p: Principal, _in: unknown, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "source", targetId: "src_01ARZ3NDEKTSV4RRFFQ69G5FAV", detailsJson: JSON.stringify({ sourceId: "src_01ARZ3NDEKTSV4RRFFQ69G5FAV" }) },
            )
            return { workspaceId: principal.workspaceId, id: "src_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, kind: "local_folder" as const, name: "test", configJson: "{}", state: "active" as const, lastSyncAt: null, lastError: null, createdAt: "2026-12-24T00:00:00.000Z" }
          },
          updateSource: async (_p: Principal, input: { readonly sourceId: `src_${string}` }, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "source", targetId: input.sourceId, detailsJson: JSON.stringify({ sourceId: input.sourceId }) },
            )
            return { workspaceId: principal.workspaceId, id: input.sourceId, kind: "local_folder" as const, name: "test", configJson: "{}", state: "active" as const, lastSyncAt: null, lastError: null, createdAt: "2026-12-24T00:00:00.000Z" }
          },
          deleteSource: async (_p: Principal, id: `src_${string}`, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "source", targetId: id, detailsJson: JSON.stringify({ sourceId: id }) },
            )
            return true
          },
          triggerSourceSync: async (_p: Principal, id: `src_${string}`, ctx: { readonly requestId: string }) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "source", targetId: id, detailsJson: JSON.stringify({ sourceId: id, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" }) },
            )
            return { sourceId: id, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const }
          },
          runPreflightJob: () => Promise.reject(new Error("unused")),
          runSourceSyncJob: () => Promise.reject(new Error("unused")),
          runUploadGc: () => Promise.reject(new Error("unused")),
          reclaimDeadReservations: () => Promise.resolve(0),
        },
        versions: {
          retry: async (
            _p: Principal,
            input: { readonly documentId: `doc_${string}`; readonly versionId: `dv_${string}`; readonly pages?: readonly number[] },
            ctx: { readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "document_version", targetId: input.versionId, detailsJson: JSON.stringify({ documentId: input.documentId, documentVersionId: input.versionId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" }) },
            )
            return { documentId: input.documentId, versionId: input.versionId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, pages: input.pages ?? null, state: "queued" as const }
          },
          cancel: async (
            _p: Principal,
            input: { readonly documentId: `doc_${string}`; readonly versionId: `dv_${string}` },
            ctx: { readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "document_version", targetId: input.versionId, detailsJson: JSON.stringify({ documentId: input.documentId, documentVersionId: input.versionId }) },
            )
            return { documentId: input.documentId, versionId: input.versionId, canceledJobs: 1, state: "canceled" as const }
          },
          reapprove: async (
            _p: Principal,
            input: { readonly documentId: `doc_${string}`; readonly versionId: `dv_${string}`; readonly budgetMicros: number },
            ctx: { readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "document_version", targetId: input.versionId, detailsJson: JSON.stringify({ documentId: input.documentId, documentVersionId: input.versionId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" }) },
            )
            return { documentId: input.documentId, versionId: input.versionId, jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const, budgetMicros: input.budgetMicros, state: "queued" as const }
          },
        },
        documents: {
          listDocuments: () => Promise.resolve({ data: [], page: { nextCursor: null, hasMore: false } }),
          listLibrary: () => Promise.resolve({ data: [], page: { nextCursor: null, hasMore: false } }),
          getDocument: () => Promise.resolve(null),
          listVersions: () => Promise.resolve(null),
          updateDocument: async (
            ...args: [Principal, `doc_${string}`, unknown, { readonly ifMatch: string | null; readonly requestId: string }]
          ) => {
            const [, documentId, , opts] = args
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: opts.requestId },
              { action: def.audit ?? "", targetType: "document", targetId: documentId, detailsJson: JSON.stringify({ documentId }) },
            )
            return {
              status: "updated" as const,
              document: {
                id: documentId,
                sourceId: "src_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
                locator: "a.pdf",
                title: "Updated",
                publisherId: null,
                publisherName: null,
                seriesId: null,
                seriesName: null,
                editionId: null,
                editionLabel: null,
                editionPeriod: null,
                publishedVersionId: null,
                itemCount: 0,
                displayState: "ready" as const,
                estimate: null,
                createdAt: "2026-12-24T00:00:00.000Z",
                deletedAt: null,
                purgeAt: null,
                etag: '"doc-1"',
              },
            }
          },
        },
        deletion: {
          trashDocument: async (
            _p: Principal,
            documentId: `doc_${string}`,
            opts: { readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: opts.requestId },
              { action: def.audit ?? "", targetType: "document", targetId: documentId, detailsJson: JSON.stringify({ documentId }) },
            )
            return {
              documentId,
              deletedAt: "2026-12-24T00:00:00.000Z",
              purgeAt: "2027-01-23T00:00:00.000Z",
              purgeJobId: null,
              canceledJobs: 0,
            }
          },
          restoreDocument: async (
            _p: Principal,
            documentId: `doc_${string}`,
            opts: { readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: opts.requestId },
              { action: def.audit ?? "", targetType: "document", targetId: documentId, detailsJson: JSON.stringify({ documentId }) },
            )
            return {
              status: "restored" as const,
              documentId,
              publishedVersionId: null,
              enqueuedJobIds: [],
            }
          },
          purgeDocument: () => Promise.reject(new Error("unused")),
          runCompact: () => Promise.reject(new Error("unused")),
          repairTombstones: () => ({ appended: 0, truncatedPartialLine: false, total: 0 }),
        },
        usage: {
          getReport: () => Promise.resolve({ totalCostMicros: 0, totalCalls: 0, bySource: [] }),
          listLimits: () => Promise.resolve({ data: [], etag: '"ul-empty"' }),
          replaceLimits: async (
            _p: Principal,
            limits: readonly { readonly scope: "workspace" | "user" | "api_key"; readonly scopeId: string; readonly period: "day" | "month"; readonly limitMicros: number; readonly mode: "block" | "warn" }[],
            opts: { readonly ifMatch: string | null; readonly requestId: string },
          ) => {
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: opts.requestId },
              { action: def.audit ?? "", targetType: "workspace", targetId: principal.workspaceId, detailsJson: JSON.stringify({ workspaceId: principal.workspaceId }) },
            )
            return { status: "updated" as const, data: limits, etag: '"ul-next"' }
          },
          hasAnyLimits: () => false,
        },
        exports: {
          createExport: async (
            _p: Principal,
            input: { readonly subjectType: "item"; readonly subjectId: `itm_${string}`; readonly format: "csv" | "tsv" | "png" },
            ctx: { readonly requestId: string },
          ) => {
            const exportId = "exp_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
            const jobId = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
            await fakeAudit.append(
              { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: ctx.requestId },
              { action: def.audit ?? "", targetType: "export", targetId: exportId, detailsJson: JSON.stringify({ exportId, jobId, subjectId: input.subjectId }) },
            )
            return {
              export: {
                id: exportId,
                subjectType: input.subjectType,
                subjectId: input.subjectId,
                format: input.format,
                state: "ready" as const,
                jobId,
                assetId: null,
                downloadUrl: null,
                createdAt: "2026-12-24T00:00:00.000Z",
              },
              job: { id: jobId, type: "export.render" as const, state: "queued" as const },
            }
          },
          getExport: () => Promise.resolve(null),
          downloadExport: () => Promise.resolve(null),
          runRenderJob: () => Promise.reject(new Error("unused")),
        },
        dashboards: dashboardAuditDouble(fakeAudit.append),
        conversations: conversationAuditDouble(fakeAudit.append),
      }

      const sampleBodies: Record<string, unknown> = {
        createCollection: {name:"Board"},
        updateCollection: {name:"Renamed"},
        addCollectionEntry: {memberType:"item",memberId:"itm_01ARZ3NDEKTSV4RRFFQ69G5FAV"},
        createComment: {targetType:"item",targetId:"itm_01ARZ3NDEKTSV4RRFFQ69G5FAV",body:"Draft"},
        updateComment: {body:"Edited"},
        createAsk: { question: "What does the table show?" },
        createConversation: {
          title: "Macro thread",
          sources: [{ documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV", documentVersionId: "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV" }],
        },
        appendConversationTurn: { question: "What does the report show?" },
        createUpload: { filename: "a.pdf", bytes: 100, sha256: "a".repeat(64) },
        completeUpload: {},
        createSource: { kind: "local_folder", name: "f", rootPath: "/tmp" },
        updateSource: { name: "f2" },
        retryDocumentVersion: { pages: [1] },
        reapproveDocumentVersion: { budgetMicros: 500_000 },
        updateDocument: { title: "Updated" },
        putUsageLimits: { limits: [] },
        createExport: { subjectType: "item", subjectId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FAV", format: "csv" },
        createDashboard: { title: "Rates", definition: { widgets: [] } },
        editDashboard: { definition: { widgets: [] } },
        generateDashboard: { prompt: "Compare editions" },
      }
      const sampleBody = sampleBodies[def.operationId]

      await def.handler({
        principal,
        params: {
          id: routeParamId(def.operationId, askId),
          vid: "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        },
        query: {},
        body: sampleBody,
        requestId: "123e4567-e89b-12d3-a456-426614174000",
        services: fakeServices,
        sseHub: createSseHub(),
        tx: () => Promise.reject(new Error("unused")),
        request: new Request("http://127.0.0.1:3000/v1/jobs/job_01ARZ3NDEKTSV4RRFFQ69G5FAV/cancel", {
          method: def.method,
          headers: { "if-match": "*" },
        }),
      })

      expect(recorded).toHaveLength(1)
      expect(recorded[0].event.action).toBe(def.audit)
      const details = JSON.parse(recorded[0].event.detailsJson ?? "{}") as Record<string, unknown>
      expect(() => {
        assertIdsOnlyDetails(details)
      }).not.toThrow()
    }
  })
})

function dashboardAuditDouble(append: (scope: WorkspaceScope, event: AuditEventInput) => Promise<void>): DashboardService {
  const version = {
    id: "dash_01ARZ3NDEKTSV4RRFFQ69G5FAV", versionId: "dbv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
    title: "Rates", versionNo: 1, origin: "user_edit" as const, definition: { widgets: [] },
  }
  const record = (scope: WorkspaceScope, action: string, id: string) => append(scope, {
    action, targetType: "dashboard", targetId: id, detailsJson: JSON.stringify({ dashboardId: id }),
  })
  return {
    create: async (p, requestId, input) => {
      await record(toWorkspaceScope(p, requestId), "dashboard.create", version.id)
      return { ...version, title: input.title, definition: input.definition }
    },
    edit: async (p, edit) => {
      const action = edit.restore ? "dashboard.restore" : "dashboard.edit"
      await record(toWorkspaceScope(p, edit.requestId), action, edit.id)
      return { ...version, id: edit.id }
    },
    start: async (p, _input, requestId) => {
      const jobId = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
      await record(toWorkspaceScope(p, requestId), "dashboard.generate", jobId)
      return { jobId }
    },
    remove: async (p, id, requestId) => {
      await record(toWorkspaceScope(p, requestId), "dashboard.delete", id)
      return { id }
    },
    get: unexpectedDashboardCall, list: unexpectedDashboardCall, versions: unexpectedDashboardCall,
    preview: unexpectedDashboardCall, run: unexpectedDashboardCall,
  }
}

function unexpectedDashboardCall(): never {
  throw new Error("Unexpected dashboard read or worker call in HTTP audit test")
}

const CONVERSATION_PARAM_OPS = new Set([
  "appendConversationTurn",
  "stopConversation",
  "deleteConversation",
])

function routeParamId(operationId: string, askId: string): string {
  if (operationId === "deleteAsk") return askId
  if (CONVERSATION_PARAM_OPS.has(operationId)) return "cnv_01ARZ3NDEKTSV4RRFFQ69G5FAV"
  return "job_01ARZ3NDEKTSV4RRFFQ69G5FAV"
}

function conversationAuditDouble(
  append: (scope: WorkspaceScope, event: AuditEventInput) => Promise<void>,
): ConversationService {
  const cnvId = "cnv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
  const trnId = "trn_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
  const askId = "ask_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
  const jobId = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
  const docId = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
  const dvId = "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
  const nowIso = "2026-12-31T00:00:00.000Z"

  return {
    create: async (p, input, requestId) => {
      await append(toWorkspaceScope(p, requestId), {
        action: "conversation.create",
        targetType: "conversation",
        targetId: cnvId,
        detailsJson: JSON.stringify({ conversationId: cnvId }),
      })
      return {
        id: cnvId,
        title: input.title ?? null,
        scopeStatus: "valid",
        scopeFingerprint: "fp_audit_1",
        sources: [
          {
            documentId: docId,
            documentVersionId: dvId,
            versionNo: 1,
            title: "Audit Doc",
            locator: "audit.pdf",
            contentRevision: "rev_1",
            status: "valid",
          },
        ],
        turnCount: 0,
        totalSettledCostMicros: 0,
        totalQuarantinedMicros: 0,
        activeTurnId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      }
    },
    appendTurn: async (p, req) => {
      await append(toWorkspaceScope(p, req.requestId), {
        action: "conversation.turn.create",
        targetType: "conversation_turn",
        targetId: trnId,
        detailsJson: JSON.stringify({ conversationId: req.conversationId, turnId: trnId, askId, jobId }),
      })
      return {
        id: trnId,
        conversationId: cnvId,
        seq: 1,
        question: req.input.question,
        state: "queued",
        askId,
        jobId,
        retryOfTurnId: null,
        answer: null,
        coverage: null,
        exhibits: [],
        cost: {
          settledMicros: 0,
          quarantinedMicros: 0,
          turnLimitMicros: 50_000,
          threadLimitMicros: 500_000,
          reconciliationState: "none",
        },
        error: null,
        createdAt: nowIso,
        startedAt: null,
        finishedAt: null,
      }
    },
    stop: async (p, id, requestId) => {
      await append(toWorkspaceScope(p, requestId), {
        action: "conversation.stop",
        targetType: "conversation",
        targetId: id,
        detailsJson: JSON.stringify({ conversationId: id, turnId: trnId, askId }),
      })
      return { conversationId: cnvId, stopped: true, turnId: trnId, askId, state: "canceled" }
    },
    remove: async (p, id, requestId) => {
      await append(toWorkspaceScope(p, requestId), {
        action: "conversation.delete",
        targetType: "conversation",
        targetId: id,
        detailsJson: JSON.stringify({ conversationId: id }),
      })
      return { id: cnvId }
    },
    list: unexpectedConversationCall,
    get: unexpectedConversationCall,
    repairStranded: unexpectedConversationCall,
  }
}

function unexpectedConversationCall(): never {
  throw new Error("Unexpected conversation read or worker call in HTTP audit test")
}
