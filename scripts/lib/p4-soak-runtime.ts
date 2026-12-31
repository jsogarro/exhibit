import { existsSync, readdirSync, statSync } from "node:fs"
import * as path from "node:path"

import type { JobView } from "../../core/application/local/jobs"
import type { LocalUserPrincipal, Principal } from "../../core/application/local/principal"
import type { BudgetDenied } from "../../core/application/ports/gateway"
import { BudgetExhaustedError, utcPeriodBounds } from "../../core/application/usage/caps"
import type { AppContainer } from "../../core/compose"
import type { Id } from "../../core/domain/ids"
import { createHandlerRegistry, registerMaintenanceHandlers, type HandlerRegistry } from "../../worker/handlers"
import { createWorkerJobLoop } from "../../worker/job-loop"
import { validateMaxUsd } from "./paid-preflight"

export const TASK_STAGE1_DETECT = "extract.page.detect" as const
const TASK_EMBED_TEXT = "embed.text" as const
const TASK_EMBED_IMAGE = "embed.image" as const
const DEFAULT_JOB_LIST_PAGE_SIZE = 100
const MAX_RETRY_ADVANCE_MS = 4_500_000

type MeteredTask = typeof TASK_STAGE1_DETECT | typeof TASK_EMBED_TEXT | typeof TASK_EMBED_IMAGE

function estimateTaskMicros(container: AppContainer, workspaceId: Id<"ws">, task: MeteredTask): number {
  let inputs:
    | { readonly imageCount: number; readonly approxInputTokens: number; readonly approxOutputTokens: number; readonly requiredCapabilities: readonly ["vision", "json_schema"] }
    | { readonly imageCount: number }
    | { readonly approxInputTokens: number }
  if (task === TASK_STAGE1_DETECT) {
    inputs = { imageCount: 1, approxInputTokens: 1_500, approxOutputTokens: 500, requiredCapabilities: ["vision", "json_schema"] }
  } else if (task === TASK_EMBED_IMAGE) {
    inputs = { imageCount: 1 }
  } else {
    inputs = { approxInputTokens: 512 }
  }
  const decision = container.gateway.route({
    workspaceId,
    task,
    inputs,
    constraints: { privacy: container.config.CS_PRIVACY_LEVEL, maxCostUsd: 1 },
    jobId: null,
  })
  const floor = task === TASK_STAGE1_DETECT ? 1_000 : 100
  return Math.max(floor, Math.round(decision.costCeilingUsd * 1_000_000))
}

async function probeWorkspaceCap(params: {
  readonly container: AppContainer
  readonly principal: LocalUserPrincipal
  readonly task: MeteredTask
}): Promise<BudgetDenied | null> {
  const estimateMicros = estimateTaskMicros(params.container, params.principal.workspaceId, params.task)
  const res = await params.container.usageMeter.reserve(params.principal, null, params.task, estimateMicros)
  if (!res.ok) {
    return res.reason === "cap" ? res : null
  }
  await params.container.usageMeter.release(res.reservation)
  return null
}

function watchCapDeniedHandlers(params: {
  readonly registry: HandlerRegistry
  readonly container: AppContainer
  readonly principal: LocalUserPrincipal
  readonly onDenied: (denied: BudgetDenied) => void
}): void {
  const checks: readonly { readonly jobType: string; readonly field: string; readonly value: string; readonly task: MeteredTask }[] = [
    { jobType: "ingest.extract_version", field: "status", value: "needs_review", task: TASK_STAGE1_DETECT },
    { jobType: "index.vectors", field: "vectorState", value: "failed", task: TASK_EMBED_TEXT },
    { jobType: "index.images", field: "imageState", value: "failed", task: TASK_EMBED_IMAGE },
  ]
  for (const check of checks) {
    const base = params.registry.get(check.jobType)
    if (!base) continue
    params.registry.register(check.jobType, async (ctx, payload) => {
      const out = await base(ctx, payload)
      if (out && typeof out === "object" && (out as Record<string, unknown>)[check.field] === check.value) {
        const denied = await probeWorkspaceCap({ container: params.container, principal: params.principal, task: check.task })
        if (denied) params.onDenied(denied)
      }
      return out
    })
  }
}

export async function applyWorkspaceSpendCap(
  container: AppContainer,
  principal: LocalUserPrincipal,
  maxUsd: number,
): Promise<number> {
  const usage = container.services.usage
  if (!usage) throw new Error("Usage service unavailable")
  const limitMicros = Math.floor(validateMaxUsd(maxUsd) * 1_000_000)
  const applied = await usage.replaceLimits(
    principal,
    [{ scope: "workspace", scopeId: principal.workspaceId, period: "month", limitMicros, mode: "block" }],
    { ifMatch: "*", requestId: "p4-soak-spend-cap" },
  )
  if (applied.status !== "updated") {
    throw new Error(`Failed to apply P4 soak spend cap (${applied.status})`)
  }
  return limitMicros
}

export async function assertWithinSpendCap(params: {
  readonly container: AppContainer
  readonly principal: LocalUserPrincipal
  readonly now: Date
  readonly maxUsd: number
  readonly limitMicros: number
  readonly capDenied: BudgetDenied | null
}): Promise<void> {
  const usage = params.container.services.usage
  if (!usage) throw new Error("Usage service unavailable")
  const { startIso, endIso } = utcPeriodBounds(params.now, "month")
  const usageReport = await usage.getReport(params.principal, { from: startIso, to: endIso })
  const spentUsd = usageReport.totalCostMicros / 1_000_000
  if (params.capDenied) {
    const remainingUsd = params.capDenied.remainingMicros / 1_000_000
    throw new BudgetExhaustedError(
      params.capDenied,
      `P4 soak spend cap reached: metered spend $${spentUsd.toFixed(4)} with $${remainingUsd.toFixed(4)} remaining against --max-usd $${params.maxUsd.toFixed(4)}`,
    )
  }
  if (usageReport.totalCostMicros > params.limitMicros) {
    throw new BudgetExhaustedError(
      { ok: false, reason: "cap", remainingMicros: 0 },
      `P4 soak spend cap exceeded: metered spend $${spentUsd.toFixed(4)} exceeded --max-usd $${params.maxUsd.toFixed(4)}`,
    )
  }
}

export async function listAllJobs(
  container: AppContainer,
  principal: Principal,
  pageSize = DEFAULT_JOB_LIST_PAGE_SIZE,
): Promise<readonly JobView[]> {
  const all: JobView[] = []
  let cursor: string | undefined
  for (;;) {
    const res = await container.services.jobs.list(principal, { limit: pageSize, ...(cursor ? { cursor } : {}) })
    all.push(...res.data)
    if (!res.page.hasMore || !res.page.nextCursor) break
    cursor = res.page.nextCursor
  }
  return all
}

export function sumDirectoryBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0
  let total = 0
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) total += sumDirectoryBytes(full)
    else if (entry.isFile()) total += statSync(full).size
  }
  return total
}

export function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes); controller.close() },
  })
}

function buildSoakRegistry(params: {
  readonly container: AppContainer
  readonly principal: LocalUserPrincipal
  readonly enforceCap: boolean
  readonly onDenied: (denied: BudgetDenied) => void
}): HandlerRegistry {
  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  if (params.enforceCap) {
    watchCapDeniedHandlers({
      registry,
      container: params.container,
      principal: params.principal,
      onDenied: params.onDenied,
    })
  }
  return registry
}

export async function drainSoakJobs(params: {
  readonly container: AppContainer
  readonly principal: LocalUserPrincipal
  readonly advanceClock: (ms: number) => void
  readonly enforceCap: boolean
  readonly jobListPageSize?: number
}): Promise<{ readonly capDenied: BudgetDenied | null; readonly stalledJobs: readonly JobView[] }> {
  const capState: { denied: BudgetDenied | null } = { denied: null }
  const registry = buildSoakRegistry({
    container: params.container,
    principal: params.principal,
    enforceCap: params.enforceCap,
    onDenied: (denied) => { capState.denied ??= denied },
  })
  const queue = params.container.sqliteJobs ?? params.container.jobs
  const loop = createWorkerJobLoop({
    workerId: "p4-soak-worker",
    queue,
    registry,
    services: params.container.services,
    concurrency: 1,
  })
  let advancedWithoutProgress = false
  for (;;) {
    const ticked = await loop.tickOnce()
    if (capState.denied) return { capDenied: capState.denied, stalledJobs: [] }
    if (ticked) {
      advancedWithoutProgress = false
      continue
    }
    const active = (await listAllJobs(params.container, params.principal, params.jobListPageSize)).filter(
      (j) => j.state === "queued" || j.state === "leased",
    )
    if (active.length === 0 && loop.runningCount() === 0) return { capDenied: null, stalledJobs: [] }
    if (advancedWithoutProgress) return { capDenied: null, stalledJobs: active }
    params.advanceClock(MAX_RETRY_ADVANCE_MS)
    await queue.reapExpired()
    advancedWithoutProgress = true
  }
}
