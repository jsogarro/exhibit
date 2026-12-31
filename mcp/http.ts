import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"

import type { LocalUserPrincipal, Principal } from "../core/application/local/principal"
import { type AppContainer, getOrCreateContainer } from "../core/compose"
import { authenticateRequest, checkHostHeader, resolveExpectedPort } from "../http/boundary"
import { applySecurityHeaders, buildSecurityHeaders } from "../http/csp"
import { ProblemError, problemResponse } from "../http/problems"
import { resolveRequestId } from "../http/request-id"
import type { AnyRouteDef } from "../http/route"
import { createMcpServer } from "./server"

export interface McpHttpHandlerOptions {
  readonly container?: AppContainer
  readonly port?: string
  readonly getLocalToken?: () => string
  readonly getLocalPrincipal?: () => Promise<LocalUserPrincipal>
  readonly routes?: readonly AnyRouteDef[]
}

async function handleAuthorizedMcpRequest(params: {
  readonly request: Request
  readonly requestId: string
  readonly nonce: string | undefined
  readonly secHeaders: Record<string, string>
  readonly container: AppContainer
  readonly options: McpHttpHandlerOptions
  readonly principal: Principal
}): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  const server = createMcpServer({
    getPrincipal: () => Promise.resolve(params.principal),
    services: params.container.services,
    sseHub: params.container.sseHub,
    routes: params.options.routes,
  })
  try {
    await server.connect(transport)
    const res = await transport.handleRequest(params.request)
    const secured = applySecurityHeaders(res, params.nonce)
    secured.headers.set("X-Request-Id", params.requestId)
    return secured
  } catch (err) {
    return problemResponse(err, params.requestId, params.secHeaders)
  } finally {
    await server.close().catch(() => {
      // Ignore transport close errors
    })
  }
}

export function createMcpHttpHandler(
  options: McpHttpHandlerOptions = {},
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

    const container = options.container ?? getOrCreateContainer()
    const auth = await authenticateRequest(request, {
      port: expectedPort,
      getLocalToken: options.getLocalToken ?? (() => container.getLocalToken()),
      getLocalPrincipal: options.getLocalPrincipal ?? (() => container.localPrincipal.getLocalPrincipal()),
    })

    if (!auth.ok) {
      const extra: Record<string, string> = { ...secHeaders }
      if (auth.status === 401) extra["WWW-Authenticate"] = 'Bearer realm="exhibit"'
      return problemResponse(
        new ProblemError(auth.status, auth.code, {
          title: auth.status === 401 ? "Unauthorized" : "Forbidden",
          detail: auth.detail,
        }),
        requestId,
        extra,
      )
    }

    return handleAuthorizedMcpRequest({
      request,
      requestId,
      nonce,
      secHeaders,
      container,
      options,
      principal: auth.principal,
    })
  }
}
