import { type AppContainer, getOrCreateContainer, type Services, txIdempotencyStorage } from "../core/compose"
import { type LocalUserPrincipal, type PrincipalView, toWorkspaceScope } from "../core/application/local/principal"
import { createSseHub, type SseHub } from "../core/application/local/sse-hub"
import type { CatalogStore, CatalogTx, WorkspaceScope } from "../core/application/ports/catalog"
import type { Clock } from "../core/domain/clock"
import { authenticateRequest, resolveExpectedPort } from "./boundary"
import { applySecurityHeaders, buildSecurityHeaders } from "./csp"
import {
  type ActiveIdempotencyClaim,
  buildReplayResponse,
  commitClaimInTx,
  finalizeIdempotencyResponse,
  handleIdempotencyClaimLost,
  IdempotencyClaimLostError,
  type IdempotencyStore,
  resolveRouteIdempotency,
  settleErrorClaim,
} from "./idempotency"
import { ProblemError, problemResponse } from "./problems"
import { createRouteRegistry, type RouteRegistry } from "./registry"
import { resolveRequestId } from "./request-id"
import type { AnyRouteDef, RouteOutput, TxRunner } from "./route"
import { parseStrictJsonBody, zodIssuesToFieldErrors } from "./strict-body"

export interface DispatcherOptions {
  readonly routes: readonly AnyRouteDef[]
  readonly port?: string
  readonly container?: AppContainer
  readonly getLocalToken?: () => string
  readonly getLocalPrincipal?: () => Promise<LocalUserPrincipal>
  readonly getPrincipalView?: () => Promise<PrincipalView>
  readonly services?: Services
  readonly catalog?: CatalogStore
  readonly idempotency?: IdempotencyStore
  readonly clock?: Clock
}

interface ResolvedDeps {
  readonly getLocalToken: () => string
  readonly getLocalPrincipal: () => Promise<LocalUserPrincipal>
  readonly services: Services
  readonly catalog?: CatalogStore
  readonly sseHub: SseHub
  readonly idempotency: IdempotencyStore | null
  readonly clock: Clock
}

const DRY_RUN_TX: TxRunner = () => Promise.reject(new Error("Transactions are disallowed in dryRun"))
const NO_CATALOG_TX: TxRunner = () => Promise.reject(new Error("Catalog is not configured"))

function resolveDeps(options: DispatcherOptions): ResolvedDeps {
  const needsContainer = !options.container && !(options.services && options.getLocalToken && options.getLocalPrincipal)
  const container = options.container ?? (needsContainer ? getOrCreateContainer() : null)
  const services = options.services ?? container?.services
  if (!services) {
    throw new Error("Dispatcher requires services or a container")
  }
  return {
    getLocalToken: options.getLocalToken ?? (() => (container ? container.getLocalToken() : "")),
    getLocalPrincipal:
      options.getLocalPrincipal ??
      (() => (container ? container.localPrincipal.getLocalPrincipal() : Promise.reject(new Error("No principal")))),
    services,
    catalog: options.catalog ?? container?.catalog,
    sseHub: container?.sseHub ?? createSseHub(),
    idempotency: options.idempotency ?? container?.idempotency ?? null,
    clock: options.clock ?? container?.clock ?? { now: () => new Date() },
  }
}

function parseQuery(request: Request, def: AnyRouteDef): Record<string, unknown> {
  if (!def.query) return {}
  const parsed = def.query.safeParse(Object.fromEntries(new URL(request.url).searchParams.entries()))
  if (!parsed.success) {
    throw new ProblemError(400, "invalid_parameter", {
      title: "Invalid query parameters",
      detail: "Query parameters failed validation",
      errors: zodIssuesToFieldErrors(parsed.error.issues),
    })
  }
  return parsed.data as Record<string, unknown>
}

function parseParams(params: Record<string, string>, def: AnyRouteDef): Record<string, unknown> {
  if (!def.params) return params
  const parsed = def.params.safeParse(params)
  if (!parsed.success) {
    throw new ProblemError(400, "invalid_parameter", {
      title: "Invalid path parameters",
      detail: "Path parameters failed validation",
      errors: zodIssuesToFieldErrors(parsed.error.issues),
    })
  }
  return parsed.data as Record<string, unknown>
}

function finalizeHttpResponse(params: {
  readonly output: RouteOutput<unknown>
  readonly def: AnyRouteDef
  readonly requestId: string
  readonly nonce: string | undefined
  readonly secHeaders: Readonly<Record<string, string>>
}): { readonly response: Response; readonly status: number; readonly responseJson: string | null } {
  const { output, def, requestId, nonce, secHeaders } = params
  if ("rawResponse" in output) {
    const secured = applySecurityHeaders(output.rawResponse, nonce)
    secured.headers.set("X-Request-Id", requestId)
    if (def.deprecated) {
      secured.headers.set("Deprecation", "true")
      secured.headers.set("Sunset", def.deprecated.sunset)
    }
    return { response: secured, status: secured.status, responseJson: null }
  }
  const status = output.status ?? 200
  const responseJson = JSON.stringify(output.body)
  const headers = new Headers(secHeaders)
  headers.set("Content-Type", "application/json")
  headers.set("X-Request-Id", requestId)
  if (def.deprecated) {
    headers.set("Deprecation", "true")
    headers.set("Sunset", def.deprecated.sunset)
  }
  if (output.headers) {
    for (const [k, v] of Object.entries(output.headers)) headers.set(k, v)
  }
  return { response: new Response(responseJson, { status, headers }), status, responseJson }
}

function createTxRunner(catalog: CatalogStore, scope: WorkspaceScope, claim: ActiveIdempotencyClaim | null): TxRunner {
  return <T>(fn: (tx: CatalogTx, s: WorkspaceScope) => Promise<T>): Promise<T> =>
    catalog.unitOfWork(scope, async (catalogTx) => {
      const result = await fn(catalogTx, scope)
      if (claim) {
        await commitClaimInTx({ catalogTx, claim, status: 200, body: result })
      }
      return result
    })
}

function matchOrThrow(registry: RouteRegistry, request: Request): { readonly route: AnyRouteDef; readonly params: Record<string, string> } {
  const matched = registry.match(request.method, new URL(request.url).pathname)
  if (matched.kind === "not_found") {
    throw new ProblemError(404, "not_found", { title: "Not Found", detail: "Route not found" })
  }
  if (matched.kind === "method_not_allowed") {
    throw new ProblemError(405, "invalid_parameter", {
      title: "Method Not Allowed",
      detail: `Allowed methods: ${matched.allowed.join(", ")}`,
      headers: { Allow: matched.allowed.join(", ") },
    })
  }
  return matched.match
}

function isDryRun(def: AnyRouteDef, body: unknown): boolean {
  return Boolean(
    def.dryRunHandler &&
      typeof body === "object" &&
      body !== null &&
      "dryRun" in body &&
      (body as { readonly dryRun?: unknown }).dryRun === true,
  )
}

async function executeMatchedRoute(params: {
  readonly def: AnyRouteDef
  readonly request: Request
  readonly routeParams: Record<string, unknown>
  readonly query: Record<string, unknown>
  readonly body: unknown
  readonly principal: LocalUserPrincipal
  readonly requestId: string
  readonly nonce: string | undefined
  readonly secHeaders: Readonly<Record<string, string>>
  readonly deps: ResolvedDeps
  readonly claim: ActiveIdempotencyClaim | null
}): Promise<Response> {
  const { def, request, routeParams, query, body, principal, requestId, nonce, secHeaders, deps, claim } = params
  const scope = toWorkspaceScope(principal, requestId)
  const tx = deps.catalog ? createTxRunner(deps.catalog, scope, claim) : NO_CATALOG_TX
  const invoke = () =>
    def.handler({ principal, params: routeParams, query, body, requestId, services: deps.services, request, sseHub: deps.sseHub, tx })
  const output = claim
    ? await txIdempotencyStorage.run({ applyInTx: (catalogTx, st, b) => commitClaimInTx({ catalogTx, claim, status: st, body: b }) }, invoke)
    : await invoke()
  const finalized = finalizeHttpResponse({ output, def, requestId, nonce, secHeaders })
  if (claim && deps.idempotency) {
    await finalizeIdempotencyResponse({
      store: deps.idempotency, workspaceId: principal.workspaceId, claim, status: finalized.status, responseJson: finalized.responseJson,
    })
  }
  return finalized.response
}

async function authenticateOrThrow(
  request: Request,
  options: DispatcherOptions,
  deps: ResolvedDeps,
): Promise<LocalUserPrincipal> {
  const auth = await authenticateRequest(request, {
    port: resolveExpectedPort(options.port),
    getLocalToken: deps.getLocalToken,
    getLocalPrincipal: deps.getLocalPrincipal,
  })
  if (!auth.ok) {
    throw new ProblemError(auth.status, auth.code, {
      title: auth.status === 401 ? "Unauthorized" : "Forbidden",
      detail: auth.detail,
    })
  }
  return auth.principal
}

async function handleRequest(
  registry: RouteRegistry,
  options: DispatcherOptions,
  request: Request,
): Promise<Response> {
  const requestId = resolveRequestId(request)
  const nonce = request.headers.get("x-nonce") ?? undefined
  const secHeaders = buildSecurityHeaders(nonce)
  const state: { claim: ActiveIdempotencyClaim | null; store: IdempotencyStore | null; workspaceId: LocalUserPrincipal["workspaceId"] | null } = {
    claim: null, store: null, workspaceId: null,
  }

  try {
    const deps = resolveDeps(options)
    state.store = deps.idempotency
    const principal = await authenticateOrThrow(request, options, deps)
    state.workspaceId = principal.workspaceId
    const matched = matchOrThrow(registry, request)
    const def = matched.route
    const routeParams = parseParams(matched.params, def)
    const query = parseQuery(request, def)
    const rawBodyBytes =
      def.method === "GET" || def.streamBody === true
        ? new Uint8Array(0)
        : new Uint8Array(await request.arrayBuffer())
    const body = def.body ? await parseStrictJsonBody(request, def.body, rawBodyBytes) : undefined

    if (isDryRun(def, body) && def.dryRunHandler) {
      const dryOut = await def.dryRunHandler({
        principal, params: routeParams, query, body, requestId, services: deps.services, request, sseHub: deps.sseHub, tx: DRY_RUN_TX,
      })
      return finalizeHttpResponse({ output: dryOut, def, requestId, nonce, secHeaders }).response
    }

    const idem = await resolveRouteIdempotency({ def, request, principal, rawBodyBytes, store: deps.idempotency, nowMs: deps.clock.now().getTime() })
    if (idem.kind === "replay") {
      return buildReplayResponse({ status: idem.status, responseJson: idem.responseJson, requestId, secHeaders })
    }
    state.claim = idem.kind === "claimed" ? idem.claim : null
    return await executeMatchedRoute({ def, request, routeParams, query, body, principal, requestId, nonce, secHeaders, deps, claim: state.claim })
  } catch (err) {
    if (err instanceof IdempotencyClaimLostError) {
      return handleIdempotencyClaimLost({ store: state.store, workspaceId: state.workspaceId, claim: state.claim, requestId, secHeaders })
    }
    const resp = problemResponse(err, requestId, secHeaders)
    await settleErrorClaim({ resp, claim: state.claim, store: state.store, workspaceId: state.workspaceId })
    return resp
  }
}

export function createV1Dispatcher(options: DispatcherOptions): (request: Request) => Promise<Response> {
  const registry = createRouteRegistry(options.routes)
  return (request: Request) => handleRequest(registry, options, request)
}
