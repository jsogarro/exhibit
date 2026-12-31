import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { CatalogStore, WorkspaceScope } from "../ports/catalog"
import { ensureFirstStart } from "../workspace/first-start"

export type Role = "owner" | "admin" | "editor" | "viewer"

export type Permission =
  | "search"
  | "document:read"
  | "document:write"
  | "document:delete"
  | "collection:read"
  | "collection:write"
  | "dashboard:read"
  | "dashboard:write"
  | "comment:read"
  | "comment:write"
  | "alert:manage"
  | "export"
  | "voice"
  | "ask"
  | "apikey:manage"
  | "member:manage"
  | "settings:manage"
  | "usage:read"
  | "workspace:delete"
  | "job:read"
  | "job:write"
  | "meta:read"

export type RateClass = "read" | "write" | "ask" | "upload" | "stream"

export interface LocalUserPrincipal {
  readonly kind: "user"
  readonly userId: Id<"usr">
  readonly workspaceId: Id<"ws">
  readonly role: Role
  readonly via: "session" | "oidc" | "local"
}

export type Principal =
  | LocalUserPrincipal
  | {
      readonly kind: "apiKey"
      readonly keyId: Id<"key">
      readonly userId: Id<"usr">
      readonly workspaceId: Id<"ws">
      readonly role: Role
      readonly scopes: ReadonlySet<"read" | "write" | "ask" | "admin">
    }
  | {
      readonly kind: "share"
      readonly linkId: Id<"shr">
      readonly workspaceId: Id<"ws">
    }
  | {
      readonly kind: "system"
      readonly job: Id<"job">
      readonly actAs: LocalUserPrincipal
    }

export interface SpeechCapabilities {
  readonly stt: boolean
  readonly tts: boolean
}

export interface PrincipalView {
  readonly user: {
    readonly id: Id<"usr">
    readonly displayName: string
  }
  readonly workspace: {
    readonly id: Id<"ws">
    readonly slug: string
    readonly name: string
  }
  readonly role: Role
  readonly via: "local"
  readonly capabilities: {
    readonly speech: SpeechCapabilities
  }
}

export interface LocalPrincipalService {
  readonly getLocalPrincipal: () => Promise<LocalUserPrincipal>
  readonly getPrincipalView: () => Promise<PrincipalView>
}

export function principalActorId(principal: Principal): string {
  if (principal.kind === "user") {
    return principal.userId
  }
  if (principal.kind === "apiKey") {
    return principal.keyId
  }
  if (principal.kind === "share") {
    return principal.linkId
  }
  return principal.actAs.userId
}

export function toWorkspaceScope(principal: Principal, requestId: string): WorkspaceScope {
  if (principal.kind === "user") {
    return {
      workspaceId: principal.workspaceId,
      actor: { kind: "user", userId: principal.userId },
      requestId,
    }
  }
  if (principal.kind === "apiKey") {
    return {
      workspaceId: principal.workspaceId,
      actor: { kind: "api_key", keyId: principal.keyId, userId: principal.userId },
      requestId,
    }
  }
  if (principal.kind === "system") {
    return {
      workspaceId: principal.actAs.workspaceId,
      actor: { kind: "system", component: principal.job },
      requestId,
    }
  }
  return {
    workspaceId: principal.workspaceId,
    actor: { kind: "system", component: principal.linkId },
    requestId,
  }
}

export function createLocalPrincipalService(deps: {
  readonly catalog: CatalogStore
  readonly clock: Clock
  readonly idGen: IdGen
  readonly speechCapabilities?: (workspace: Id<"ws">) => SpeechCapabilities
}): LocalPrincipalService {
  let cached: LocalUserPrincipal | null = null
  let speech: SpeechCapabilities = { stt: false, tts: false }

  async function getLocalPrincipal(): Promise<LocalUserPrincipal> {
    if (cached) {
      return cached
    }
    const boot = await ensureFirstStart({
      catalog: deps.catalog,
      clock: deps.clock,
      idGen: deps.idGen,
    })
    if (deps.speechCapabilities) speech = deps.speechCapabilities(boot.workspaceId)
    cached = {
      kind: "user",
      userId: boot.userId,
      workspaceId: boot.workspaceId,
      role: "owner",
      via: "local",
    }
    return cached
  }

  return {
    getLocalPrincipal,
    async getPrincipalView(): Promise<PrincipalView> {
      const p = await getLocalPrincipal()
      return {
        user: { id: p.userId, displayName: "Local Owner" },
        workspace: { id: p.workspaceId, slug: "default", name: "Default" },
        role: p.role,
        via: "local",
        capabilities: { speech },
      }
    },
  }
}
