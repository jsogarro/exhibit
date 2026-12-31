import { NextResponse, type NextRequest } from "next/server"

import { checkHostHeader, resolveExpectedPort } from "./http/boundary"
import { buildCspHeader, buildSecurityHeaders, generateNonce } from "./http/csp"
import { ProblemError, problemResponse } from "./http/problems"
import { resolveRequestId } from "./http/request-id"

export function proxy(request: NextRequest): Response {
  const requestId = resolveRequestId(request)
  const nonce = generateNonce()
  const csp = buildCspHeader(nonce)
  const secHeaders = buildSecurityHeaders(nonce)
  const expectedPort = resolveExpectedPort()
  const hostHeader = request.headers.get("host")

  if (!checkHostHeader(hostHeader, expectedPort)) {
    return problemResponse(
      new ProblemError(403, "forbidden", { title: "Forbidden", detail: "Host header is not allowed" }),
      requestId,
      secHeaders,
    )
  }

  const requestHeaders = new Headers(request.headers)
  requestHeaders.set("x-nonce", nonce)
  requestHeaders.set("x-request-id", requestId)
  requestHeaders.set("Content-Security-Policy", csp)

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  })

  for (const [key, value] of Object.entries(secHeaders)) {
    response.headers.set(key, value)
  }
  response.headers.set("X-Request-Id", requestId)
  return response
}
