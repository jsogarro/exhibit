import crypto from "node:crypto"

import { IDEMPOTENCY_TTL_MS, type IdempotencyStore, TAKEOVER_AGE_MS } from "../core/application/local/idempotency"
import { type LocalUserPrincipal, principalActorId } from "../core/application/local/principal"
import type { CatalogTx } from "../core/application/ports/catalog"
import type { Id } from "../core/domain/ids"
import { ProblemError, problemResponse } from "./problems"
import { type AnyRouteDef, classifyRoute } from "./route"

export { IDEMPOTENCY_TTL_MS, TAKEOVER_AGE_MS, type IdempotencyStore }

export class IdempotencyClaimLostError extends Error {
  readonly code = "idempotency_claim_lost"
  constructor() {
    super("Idempotency claim was superseded by another request")
    this.name = "IdempotencyClaimLostError"
  }
}

export interface ActiveIdempotencyClaim {
  readonly key: string
  readonly principalId: string
  readonly requestHash: Uint8Array
  readonly expiresAt: string
  readonly claimedAt?: string
  readonly singleUnit: boolean
  readonly getCommitted: () => { readonly committed: boolean; readonly status: number; readonly responseJson: string }
  readonly markCommitted: (status: number, responseJson: string) => void
}

type ClaimResolution =
  | { readonly kind: "none" }
  | { readonly kind: "replay"; readonly status: number; readonly responseJson: string }
  | { readonly kind: "claimed"; readonly claim: ActiveIdempotencyClaim }

interface ClaimArgs {
  readonly store: IdempotencyStore
  readonly workspaceId: Id<"ws">
  readonly principalId: string
  readonly key: string
  readonly requestHash: Uint8Array
  readonly nowIso: string
  readonly expiresAt: string
}

function makeActiveClaim(base: {
  readonly key: string; readonly principalId: string; readonly requestHash: Uint8Array
  readonly expiresAt: string; readonly claimedAt?: string; readonly singleUnit: boolean
}): ActiveIdempotencyClaim {
  let committed = false
  let status = 200
  let responseJson = "null"
  return {
    ...base,
    getCommitted: () => ({ committed, status, responseJson }),
    markCommitted(nextStatus: number, nextJson: string) {
      committed = true
      status = nextStatus
      responseJson = nextJson
    },
  }
}

export function extractIdempotencyKey(request: Request): string | null {
  const raw = request.headers.get("idempotency-key")
  if (raw === null) return null
  const key = raw.trim()
  if (key.length < 16 || key.length > 128 || /[\0\r\n]/.test(key)) {
    throw new ProblemError(400, "invalid_parameter", {
      title: "Invalid Idempotency-Key",
      detail: "Idempotency-Key must be 16 to 128 characters",
    })
  }
  return key
}

export function hashRequestForIdempotency(method: string, pathname: string, bodyBytes: Uint8Array): Uint8Array {
  const h = crypto.createHash("sha256")
  h.update(method.toUpperCase())
  h.update("\0")
  h.update(pathname)
  h.update("\0")
  h.update(bodyBytes)
  return new Uint8Array(h.digest())
}

export function buildReplayResponse(params: {
  readonly status: number; readonly responseJson: string; readonly requestId: string; readonly secHeaders: Readonly<Record<string, string>>
}): Response {
  const headers = new Headers(params.secHeaders)
  headers.set("Content-Type", params.status >= 400 ? "application/problem+json" : "application/json")
  headers.set("X-Request-Id", params.requestId)
  headers.set("Idempotent-Replayed", "true")
  return new Response(params.responseJson, { status: params.status, headers })
}

async function acquireSingleUnitClaim(params: ClaimArgs): Promise<ClaimResolution> {
  const existing = await params.store.get(params.workspaceId, params.principalId, params.key)
  if (existing?.state === "done" && existing.expiresAt > params.nowIso) {
    if (!Buffer.from(existing.requestHash).equals(Buffer.from(params.requestHash))) {
      throw new ProblemError(422, "idempotency_key_reuse", {
        title: "Idempotency key reuse",
        detail: "Idempotency-Key was already used with a different request payload",
      })
    }
    return { kind: "replay", status: existing.status ?? 200, responseJson: existing.responseJson ?? "null" }
  }
  return {
    kind: "claimed",
    claim: makeActiveClaim({
      key: params.key, principalId: params.principalId, requestHash: params.requestHash, expiresAt: params.expiresAt, singleUnit: true,
    }),
  }
}

async function acquireTwoPhaseClaim(params: ClaimArgs): Promise<ClaimResolution> {
  const outcome = await params.store.claim({
    workspaceId: params.workspaceId, principalId: params.principalId, key: params.key,
    requestHash: params.requestHash, nowIso: params.nowIso, expiresAt: params.expiresAt, takeoverAgeMs: TAKEOVER_AGE_MS,
  })
  if (outcome.kind === "replay") return outcome
  if (outcome.kind === "hash_mismatch") {
    throw new ProblemError(422, "idempotency_key_reuse", {
      title: "Idempotency key reuse",
      detail: "Idempotency-Key was already used with a different request payload",
    })
  }
  if (outcome.kind === "in_progress") {
    throw new ProblemError(409, "idempotency_in_progress", {
      title: "Request in progress",
      detail: "A request with this Idempotency-Key is currently running",
      headers: { "Retry-After": "1" },
    })
  }
  return {
    kind: "claimed",
    claim: makeActiveClaim({
      key: params.key, principalId: params.principalId, requestHash: params.requestHash,
      expiresAt: outcome.expiresAt, claimedAt: outcome.claimedAt, singleUnit: false,
    }),
  }
}

export async function resolveRouteIdempotency(params: {
  readonly def: AnyRouteDef; readonly request: Request; readonly principal: LocalUserPrincipal
  readonly rawBodyBytes: Uint8Array; readonly store: IdempotencyStore | null; readonly nowMs: number
}): Promise<ClaimResolution> {
  const { def, request, principal, rawBodyBytes, store, nowMs } = params
  if (classifyRoute(def) !== "mutating") return { kind: "none" }
  const key = extractIdempotencyKey(request)
  if (!key) {
    if (def.idempotency === "required") {
      throw new ProblemError(400, "idempotency_key_required", {
        title: "Idempotency-Key required",
        detail: "This operation requires an Idempotency-Key header",
      })
    }
    return { kind: "none" }
  }
  if (!store) return { kind: "none" }
  const args: ClaimArgs = {
    store,
    workspaceId: principal.workspaceId,
    principalId: principalActorId(principal),
    key,
    requestHash: hashRequestForIdempotency(def.method, new URL(request.url).pathname, rawBodyBytes),
    nowIso: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + IDEMPOTENCY_TTL_MS).toISOString(),
  }
  return def.singleUnit ? acquireSingleUnitClaim(args) : acquireTwoPhaseClaim(args)
}

export async function commitClaimInTx(params: {
  readonly catalogTx: CatalogTx; readonly claim: ActiveIdempotencyClaim; readonly status: number; readonly body: unknown
}): Promise<void> {
  const { catalogTx, claim, status, body } = params
  const responseJson = JSON.stringify(body)
  const ok = await catalogTx.idempotency.done({
    principalId: claim.principalId, key: claim.key, requestHash: claim.requestHash,
    status, responseJson, expiresAt: claim.expiresAt,
    ...(claim.claimedAt === undefined ? {} : { claimedAt: claim.claimedAt }),
  })
  if (!ok) throw new IdempotencyClaimLostError()
  claim.markCommitted(status, responseJson)
}

export async function finalizeIdempotencyResponse(params: {
  readonly store: IdempotencyStore; readonly workspaceId: Id<"ws">; readonly claim: ActiveIdempotencyClaim
  readonly status: number; readonly responseJson: string | null
}): Promise<void> {
  const { store, workspaceId, claim, status, responseJson } = params
  if (claim.claimedAt === undefined) return
  if (status >= 500) {
    await store.release({ workspaceId, principalId: claim.principalId, key: claim.key, claimedAt: claim.claimedAt })
    return
  }
  const prev = claim.getCommitted()
  const needsUpdate = responseJson !== null && (!prev.committed || status !== prev.status || responseJson !== prev.responseJson)
  if (!needsUpdate) return
  const updated = await store.updateDone({
    workspaceId, principalId: claim.principalId, key: claim.key, claimedAt: claim.claimedAt, status, responseJson, expiresAt: claim.expiresAt,
  })
  if (!updated) throw new IdempotencyClaimLostError()
}

export async function settleErrorClaim(params: {
  readonly resp: Response; readonly claim: ActiveIdempotencyClaim | null
  readonly store: IdempotencyStore | null; readonly workspaceId: Id<"ws"> | null
}): Promise<void> {
  const { resp, claim, store, workspaceId } = params
  if (!claim || !store || !workspaceId || claim.claimedAt === undefined) return
  if (resp.status >= 500) {
    await store.release({ workspaceId, principalId: claim.principalId, key: claim.key, claimedAt: claim.claimedAt })
  } else if (!claim.getCommitted().committed) {
    const text = await resp.clone().text()
    await store.updateDone({
      workspaceId, principalId: claim.principalId, key: claim.key, claimedAt: claim.claimedAt, status: resp.status, responseJson: text, expiresAt: claim.expiresAt,
    })
  }
}

export async function handleIdempotencyClaimLost(params: {
  readonly store: IdempotencyStore | null; readonly workspaceId: Id<"ws"> | null; readonly claim: ActiveIdempotencyClaim | null
  readonly requestId: string; readonly secHeaders: Readonly<Record<string, string>>
}): Promise<Response> {
  const { store, workspaceId, claim, requestId, secHeaders } = params
  if (claim && store && workspaceId) {
    const current = await store.get(workspaceId, claim.principalId, claim.key)
    if (current?.state === "done" && Buffer.from(current.requestHash).equals(Buffer.from(claim.requestHash))) {
      return buildReplayResponse({ status: current.status ?? 200, responseJson: current.responseJson ?? "null", requestId, secHeaders })
    }
  }
  return problemResponse(
    new ProblemError(409, "idempotency_in_progress", {
      title: "Request in progress",
      detail: "A request with this Idempotency-Key is currently running",
      headers: { "Retry-After": "1" },
    }),
    requestId,
    secHeaders,
  )
}
