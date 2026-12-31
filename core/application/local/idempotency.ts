import { AsyncLocalStorage } from "node:async_hooks"

import type { Id } from "../../domain/ids"
import type { CatalogTx } from "../ports/catalog"

export interface TxIdempotencyHook {
  readonly applyInTx: (tx: CatalogTx, status: number, body: unknown) => Promise<void>
}

export const txIdempotencyStorage = new AsyncLocalStorage<TxIdempotencyHook>()

export const TAKEOVER_AGE_MS = 120_000
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000

export interface IdempotencyRow {
  readonly workspaceId: Id<"ws">
  readonly principalId: string
  readonly key: string
  readonly requestHash: Uint8Array
  readonly state: "running" | "done"
  readonly status: number | null
  readonly responseJson: string | null
  readonly createdAt: string
  readonly expiresAt: string
}

export type IdempotencyClaimOutcome =
  | { readonly kind: "claimed"; readonly claimedAt: string; readonly expiresAt: string }
  | { readonly kind: "replay"; readonly status: number; readonly responseJson: string }
  | { readonly kind: "in_progress" }
  | { readonly kind: "hash_mismatch" }

export interface IdempotencyClaimInput {
  readonly workspaceId: Id<"ws">
  readonly principalId: string
  readonly key: string
  readonly requestHash: Uint8Array
  readonly nowIso: string
  readonly expiresAt: string
  readonly takeoverAgeMs?: number
}

export interface IdempotencyReleaseInput {
  readonly workspaceId: Id<"ws">
  readonly principalId: string
  readonly key: string
  readonly claimedAt: string
}

export interface IdempotencyFinalizeInput {
  readonly workspaceId: Id<"ws">
  readonly principalId: string
  readonly key: string
  readonly claimedAt: string
  readonly status: number
  readonly responseJson: string
  readonly expiresAt: string
}

export interface IdempotencyStore {
  claim(input: IdempotencyClaimInput): Promise<IdempotencyClaimOutcome>
  release(input: IdempotencyReleaseInput): Promise<void>
  updateDone(input: IdempotencyFinalizeInput): Promise<boolean>
  get(workspaceId: Id<"ws">, principalId: string, key: string): Promise<IdempotencyRow | null>
}

export function hashBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b))
}

function memoryKey(workspaceId: string, principalId: string, key: string): string {
  return `${workspaceId}\0${principalId}\0${key}`
}

function makeRunningRow(input: IdempotencyClaimInput): IdempotencyRow {
  return {
    workspaceId: input.workspaceId,
    principalId: input.principalId,
    key: input.key,
    requestHash: new Uint8Array(input.requestHash),
    state: "running",
    status: null,
    responseJson: null,
    createdAt: input.nowIso,
    expiresAt: input.expiresAt,
  }
}

function claimInMemory(
  rows: Map<string, IdempotencyRow>,
  input: IdempotencyClaimInput,
): IdempotencyClaimOutcome {
  const k = memoryKey(input.workspaceId, input.principalId, input.key)
  const existing = rows.get(k)
  if (!existing || (existing.state === "done" && existing.expiresAt <= input.nowIso)) {
    rows.set(k, makeRunningRow(input))
    return { kind: "claimed", claimedAt: input.nowIso, expiresAt: input.expiresAt }
  }
  if (!hashBytesEqual(existing.requestHash, input.requestHash)) {
    return { kind: "hash_mismatch" }
  }
  if (existing.state === "done") {
    return {
      kind: "replay",
      status: existing.status ?? 200,
      responseJson: existing.responseJson ?? "null",
    }
  }
  const takeoverMs = input.takeoverAgeMs ?? TAKEOVER_AGE_MS
  if (Date.parse(input.nowIso) - Date.parse(existing.createdAt) < takeoverMs) {
    return { kind: "in_progress" }
  }
  rows.set(k, { ...existing, createdAt: input.nowIso, expiresAt: input.expiresAt })
  return { kind: "claimed", claimedAt: input.nowIso, expiresAt: input.expiresAt }
}

export function createMemoryIdempotencyStore(): IdempotencyStore {
  const rows = new Map<string, IdempotencyRow>()
  return {
    claim: (input) => Promise.resolve(claimInMemory(rows, input)),
    release(input) {
      const k = memoryKey(input.workspaceId, input.principalId, input.key)
      if (rows.get(k)?.createdAt === input.claimedAt) {
        rows.delete(k)
      }
      return Promise.resolve()
    },
    updateDone(input) {
      const k = memoryKey(input.workspaceId, input.principalId, input.key)
      const existing = rows.get(k)
      if (existing?.createdAt !== input.claimedAt) {
        return Promise.resolve(false)
      }
      rows.set(k, {
        ...existing,
        state: "done",
        status: input.status,
        responseJson: input.responseJson,
        expiresAt: input.expiresAt,
      })
      return Promise.resolve(true)
    },
    get: (workspaceId, principalId, key) =>
      Promise.resolve(rows.get(memoryKey(workspaceId, principalId, key)) ?? null),
  }
}
