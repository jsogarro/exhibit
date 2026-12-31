import type { Id } from "../../domain/ids"
import type { WorkspaceScope } from "./catalog"

export type JobState = "queued" | "leased" | "succeeded" | "failed" | "dead" | "canceled"

export interface JobRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"job">
  readonly type: string
  readonly state: JobState
  readonly priority: number
  readonly runAfter: string
  readonly attempts: number
  readonly maxAttempts: number
  readonly idempotencyKey: string
  readonly payloadJson: string
  readonly resultJson: string | null
  readonly errorJson: string | null
  readonly leaseOwner: string | null
  readonly leaseExpiresAt: string | null
  readonly heartbeatAt: string | null
  readonly cancelRequestedAt: string | null
  readonly parentJobId: Id<"job"> | null
  readonly budgetMicros: number | null
  readonly spentMicros: number
  readonly actorJson: string | null
  readonly progressJson: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt: string | null
}

export interface NewJob {
  readonly type: string
  readonly idempotencyKey: string
  readonly payloadJson: string
  readonly priority?: number
  readonly runAfter?: string
  readonly maxAttempts?: number
  readonly parentJobId?: Id<"job"> | null
  readonly budgetMicros?: number | null
  readonly actorJson?: string | null
  readonly progressJson?: string | null
}

export interface JobError {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
  readonly retryAfterMs?: number
}

export interface JobEvent {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly seq: number
  readonly at: string
  readonly stage: string
  readonly detailJson: string
}

export interface JobEventInput {
  readonly stage: string
  readonly detail: unknown
}

export type JobResult = unknown

export interface JobQueue {
  enqueue(scope: WorkspaceScope, job: NewJob): Promise<{ readonly job: JobRow; readonly created: boolean }>
  claim(workerId: string, types: readonly string[], leaseMs: number): Promise<JobRow | null>
  heartbeat(id: Id<"job">, workerId: string, attempt: number): Promise<"ok" | "lost">
  complete(id: Id<"job">, workerId: string, attempt: number, result: JobResult): Promise<boolean>
  fail(id: Id<"job">, workerId: string, attempt: number, error: JobError): Promise<"retry" | "dead" | "failed">
  events(id: Id<"job">, afterSeq: number): Promise<readonly JobEvent[]>
  reapExpired(): Promise<number>
}
