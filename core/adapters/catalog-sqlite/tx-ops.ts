import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { IdGen } from "../../domain/ids"
import type {
  Actor,
  AuditEventInput,
  CatalogTx,
  IdempotencyDoneInput,
  PolymorphicParentRef,
  WorkspaceScope,
} from "../../application/ports/catalog"
import type { NewJob } from "../../application/ports/jobs"
import { LeaseLostError } from "../../application/ports/lease"
import { mapJob, type RawJobRow } from "./mappers"
import { handlePolymorphicParentDeleted } from "./polymorphic"

export interface TxContext {
  readonly db: Database.Database
  readonly unitScope: WorkspaceScope
  readonly clock: Clock
  readonly idGen: IdGen
}

function actorIdFor(actor: Actor): string {
  if (actor.kind === "user") {
    return actor.userId
  }
  if (actor.kind === "api_key") {
    return actor.keyId
  }
  return actor.component
}

function buildAuditWriter(ctx: TxContext): CatalogTx["audit"] {
  const { db, clock, idGen } = ctx
  return {
    append(scope: WorkspaceScope, event: AuditEventInput) {
      const nextSeqRow = db
        .prepare("select coalesce(max(seq), 0) + 1 as next_seq from audit_event where workspace_id = ?")
        .get(scope.workspaceId) as { next_seq: number }
      const id = idGen.next("aud")
      const nowIso = clock.now().toISOString()
      db.prepare(
        `insert into audit_event (
           workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        scope.workspaceId,
        nextSeqRow.next_seq,
        id,
        nowIso,
        scope.actor.kind,
        actorIdFor(scope.actor),
        event.action,
        event.targetType ?? null,
        event.targetId ?? null,
        event.outcome ?? "ok",
        scope.requestId,
        event.detailsJson ?? "{}",
      )
      return Promise.resolve()
    },
  }
}

function buildTxJobs(ctx: TxContext): CatalogTx["jobs"] {
  const { db, unitScope, clock, idGen } = ctx
  return {
    enqueue(input: NewJob) {
      const nowIso = clock.now().toISOString()
      const id = idGen.next("job")
      const res = db
        .prepare(
          `insert or ignore into job (
             workspace_id, id, type, state, priority, run_after, max_attempts,
             idempotency_key, payload_json, parent_job_id, budget_micros, actor_json, created_at, updated_at
           ) values (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          unitScope.workspaceId,
          id,
          input.type,
          input.priority ?? 0,
          input.runAfter ?? nowIso,
          input.maxAttempts ?? 5,
          input.idempotencyKey,
          input.payloadJson,
          input.parentJobId ?? null,
          input.budgetMicros ?? null,
          input.actorJson ?? null,
          nowIso,
          nowIso,
        )
      const created = res.changes > 0
      const row = db
        .prepare("select * from job where workspace_id = ? and type = ? and idempotency_key = ?")
        .get(unitScope.workspaceId, input.type, input.idempotencyKey) as RawJobRow
      return Promise.resolve({ job: mapJob(row), created })
    },
  }
}

function buildTxIdempotency(ctx: TxContext): CatalogTx["idempotency"] {
  const { db, unitScope, clock } = ctx
  return {
    done(input: IdempotencyDoneInput) {
      const nowIso = clock.now().toISOString()
      const hashBuf = Buffer.from(input.requestHash)
      if (input.claimedAt !== undefined) {
        const res = db
          .prepare(
            `update idempotency_key
             set state = 'done', status = ?, response_json = ?, expires_at = ?
             where workspace_id = ? and principal_id = ? and key = ? and created_at = ?`,
          )
          .run(
            input.status,
            input.responseJson,
            input.expiresAt,
            unitScope.workspaceId,
            input.principalId,
            input.key,
            input.claimedAt,
          )
        return Promise.resolve(res.changes > 0)
      }
      const res = db
        .prepare(
          `insert into idempotency_key (
             workspace_id, principal_id, key, request_hash, state, status, response_json, created_at, expires_at
           ) values (?, ?, ?, ?, 'done', ?, ?, ?, ?)
           on conflict (workspace_id, principal_id, key) do update set
             state = 'done', status = excluded.status, response_json = excluded.response_json, expires_at = excluded.expires_at`,
        )
        .run(
          unitScope.workspaceId,
          input.principalId,
          input.key,
          hashBuf,
          input.status,
          input.responseJson,
          nowIso,
          input.expiresAt,
        )
      return Promise.resolve(res.changes > 0)
    },
  }
}

export function buildTxOps(ctx: TxContext): Pick<
  CatalogTx,
  "audit" | "jobs" | "idempotency" | "lease" | "polymorphic"
> {
  return {
    audit: buildAuditWriter(ctx),
    jobs: buildTxJobs(ctx),
    idempotency: buildTxIdempotency(ctx),
    lease: {
      checkEpoch(name: string, expectedEpoch: number) {
        const row = ctx.db.prepare("select epoch from lease where name = ?").get(name) as
          | { readonly epoch: number }
          | undefined
        if (row?.epoch !== expectedEpoch) {
          return Promise.reject(new LeaseLostError(name, expectedEpoch))
        }
        return Promise.resolve()
      },
    },
    polymorphic: {
      onParentDeleted(scope: WorkspaceScope, ref: PolymorphicParentRef) {
        handlePolymorphicParentDeleted(ctx.db, scope, ref)
        return Promise.resolve()
      },
    },
  }
}
