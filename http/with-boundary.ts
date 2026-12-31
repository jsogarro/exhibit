import { getOrCreateContainer } from "../core/compose"
import type { LocalUserPrincipal } from "../core/application/local/principal"
import { authenticateRequest, type AuthResult, checkHostHeader, resolveExpectedPort } from "./boundary"
import { applySecurityHeaders, buildSecurityHeaders } from "./csp"
import { ProblemError, problemResponse } from "./problems"
import { resolveRequestId } from "./request-id"

export interface BoundaryContext {
  readonly requestId: string
  readonly principal: LocalUserPrincipal | null
}

export interface WithBoundaryOptions {
  readonly public?: boolean
  readonly port?: string
  readonly getLocalToken?: () => string
  readonly getLocalPrincipal?: () => Promise<LocalUserPrincipal>
}

export type BoundaryHandler = (request: Request, ctx: BoundaryContext) => Promise<Response> | Response

function authenticateForBoundary(
  request: Request,
  expectedPort: string,
  options: WithBoundaryOptions,
): Promise<AuthResult> {
  if (options.getLocalToken && options.getLocalPrincipal) {
    return authenticateRequest(request, {
      port: expectedPort,
      getLocalToken: options.getLocalToken,
      getLocalPrincipal: options.getLocalPrincipal,
    })
  }
  const container = getOrCreateContainer()
  return authenticateRequest(request, {
    port: expectedPort,
    getLocalToken: options.getLocalToken ?? (() => container.getLocalToken()),
    getLocalPrincipal:
      options.getLocalPrincipal ?? (() => container.localPrincipal.getLocalPrincipal()),
  })
}

export function withBoundary(
  handler: BoundaryHandler,
  options: WithBoundaryOptions = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const requestId = resolveRequestId(request)
    const nonce = request.headers.get("x-nonce") ?? undefined
    const secHeaders = buildSecurityHeaders(nonce)
    const expectedPort = resolveExpectedPort(options.port)
    const hostHeader = request.headers.get("host") ?? new URL(request.url).host

    if (!checkHostHeader(hostHeader, expectedPort)) {
      return problemResponse(
        new ProblemError(403, "forbidden", { title: "Forbidden", detail: "Host header is not allowed" }),
        requestId,
        secHeaders,
      )
    }

    let principal: LocalUserPrincipal | null = null
    if (!options.public) {
      const auth = await authenticateForBoundary(request, expectedPort, options)
      if (!auth.ok) {
        const extra =
          auth.status === 401
            ? { ...secHeaders, "WWW-Authenticate": 'Bearer realm="exhibit"' }
            : secHeaders
        return problemResponse(
          new ProblemError(auth.status, auth.code, {
            title: auth.status === 401 ? "Unauthorized" : "Forbidden",
            detail: auth.detail,
          }),
          requestId,
          extra,
        )
      }
      principal = auth.principal
    }

    try {
      const res = await handler(request, { requestId, principal })
      const secured = applySecurityHeaders(res, nonce)
      secured.headers.set("X-Request-Id", requestId)
      return secured
    } catch (err) {
      return problemResponse(err, requestId, secHeaders)
    }
  }
}
