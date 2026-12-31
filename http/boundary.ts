import type { LocalUserPrincipal } from "../core/application/local/principal"
import { LOCAL_TOKEN_COOKIE, verifyLocalToken } from "../core/application/local/token"
import { buildSecurityHeaders } from "./csp"
import { ProblemError, problemResponse } from "./problems"
import { resolveRequestId } from "./request-id"

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

export function assertLoopbackBindHost(host: string): void {
  if (!isLoopbackBindHost(host)) {
    throw new Error(
      `Invalid CS_BIND_HOST: "${host}" is not a loopback address (expected 127.0.0.1, localhost, or ::1)`,
    )
  }
}

export function resolveExpectedPort(explicitPort?: string): string {
  return (explicitPort ?? process.env.PORT ?? "3000").trim()
}

function parseBracketedHost(
  trimmed: string,
): { readonly hostname: string; readonly port: string | null } | null {
  const close = trimmed.indexOf("]")
  if (close === -1) {
    return null
  }
  const hostname = trimmed.slice(0, close + 1)
  const rest = trimmed.slice(close + 1)
  if (rest === "") {
    return { hostname, port: null }
  }
  if (!rest.startsWith(":")) {
    return null
  }
  const port = rest.slice(1)
  return /^\d+$/.test(port) ? { hostname, port } : null
}

function parsePlainHost(
  trimmed: string,
): { readonly hostname: string; readonly port: string | null } | null {
  const colon = trimmed.indexOf(":")
  if (colon === -1) {
    return { hostname: trimmed, port: null }
  }
  if (trimmed.slice(colon + 1).includes(":")) {
    return null
  }
  const hostname = trimmed.slice(0, colon)
  const port = trimmed.slice(colon + 1)
  return /^\d+$/.test(port) ? { hostname, port } : null
}

export function parseHostHeader(
  hostHeader: string | null,
): { readonly hostname: string; readonly port: string | null } | null {
  if (!hostHeader) {
    return null
  }
  const trimmed = hostHeader.trim().toLowerCase()
  if (trimmed.length === 0 || /[\s/\\@]/.test(trimmed)) {
    return null
  }
  return trimmed.startsWith("[") ? parseBracketedHost(trimmed) : parsePlainHost(trimmed)
}

export function checkHostHeader(hostHeader: string | null, expectedPort: string): boolean {
  const parsed = parseHostHeader(hostHeader)
  if (!parsed || !LOOPBACK_HOSTS.has(parsed.hostname)) {
    return false
  }
  return (parsed.port ?? "80") === expectedPort
}

function isAllowedOrigin(origin: string, expectedPort: string): boolean {
  if (origin === "null") {
    return false
  }
  if (!URL.canParse(origin)) {
    return false
  }
  const parsed = new URL(origin)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false
  }
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80")
  return effectivePort === expectedPort
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>()
  if (!cookieHeader) {
    return map
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) {
      continue
    }
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name.length > 0 && !map.has(name)) {
      map.set(name, value)
    }
  }
  return map
}

export function extractAuthToken(
  request: Request,
): { readonly kind: "bearer" | "cookie"; readonly token: string } | null {
  const auth = request.headers.get("authorization")
  const match = auth ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null
  if (match) {
    return { kind: "bearer", token: match[1] }
  }
  const cookieToken = parseCookieHeader(request.headers.get("cookie")).get(LOCAL_TOKEN_COOKIE)
  return cookieToken ? { kind: "cookie", token: cookieToken } : null
}

function isCookieFetchAllowed(request: Request): boolean {
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? null
  if (secFetchSite === null || secFetchSite === "same-origin" || secFetchSite === "none") {
    return true
  }
  const secFetchMode = request.headers.get("sec-fetch-mode")?.trim().toLowerCase() ?? null
  const secFetchDest = request.headers.get("sec-fetch-dest")?.trim().toLowerCase() ?? null
  return (
    request.method.toUpperCase() === "GET" &&
    secFetchMode === "navigate" &&
    secFetchDest === "document"
  )
}

export function checkOriginAndFetchMetadata(
  request: Request,
  expectedPort: string,
  authKind: "bearer" | "cookie",
): boolean {
  const origin = request.headers.get("origin")
  if (origin !== null && !isAllowedOrigin(origin, expectedPort)) {
    return false
  }
  return authKind === "cookie" ? isCookieFetchAllowed(request) : true
}

export interface AuthenticateOptions {
  readonly port?: string
  readonly getLocalToken: () => string
  readonly getLocalPrincipal: () => Promise<LocalUserPrincipal>
}

export type AuthResult =
  | { readonly ok: true; readonly principal: LocalUserPrincipal; readonly authKind: "bearer" | "cookie" }
  | { readonly ok: false; readonly status: 401 | 403; readonly code: "unauthenticated" | "forbidden"; readonly detail: string }

export async function authenticateRequest(
  request: Request,
  options: AuthenticateOptions,
): Promise<AuthResult> {
  const expectedPort = resolveExpectedPort(options.port)
  const hostHeader = request.headers.get("host") ?? new URL(request.url).host
  if (!checkHostHeader(hostHeader, expectedPort)) {
    return { ok: false, status: 403, code: "forbidden", detail: "Host header is not allowed" }
  }

  const origin = request.headers.get("origin")
  if (origin !== null && !isAllowedOrigin(origin, expectedPort)) {
    return { ok: false, status: 403, code: "forbidden", detail: "Origin is not allowed" }
  }

  const extracted = extractAuthToken(request)
  if (!extracted) {
    return { ok: false, status: 401, code: "unauthenticated", detail: "Local token is required" }
  }

  if (!verifyLocalToken(options.getLocalToken(), extracted.token)) {
    return { ok: false, status: 401, code: "unauthenticated", detail: "Invalid local token" }
  }

  if (!checkOriginAndFetchMetadata(request, expectedPort, extracted.kind)) {
    return { ok: false, status: 403, code: "forbidden", detail: "Cross-origin or disallowed fetch metadata" }
  }

  return { ok: true, principal: await options.getLocalPrincipal(), authKind: extracted.kind }
}

export function buildAuthCookieResponse(
  request: Request,
  options: { readonly port?: string; readonly getLocalToken: () => string },
): Response {
  const requestId = resolveRequestId(request)
  const secHeaders = buildSecurityHeaders()
  const expectedPort = resolveExpectedPort(options.port)
  const hostHeader = request.headers.get("host") ?? new URL(request.url).host

  if (!checkHostHeader(hostHeader, expectedPort)) {
    return problemResponse(
      new ProblemError(403, "forbidden", { title: "Forbidden", detail: "Host header is not allowed" }),
      requestId,
      secHeaders,
    )
  }

  const token = new URL(request.url).searchParams.get("token") ?? ""
  if (!token || !verifyLocalToken(options.getLocalToken(), token)) {
    return problemResponse(
      new ProblemError(401, "unauthenticated", { title: "Unauthorized", detail: "Invalid local token" }),
      requestId,
      secHeaders,
    )
  }

  const headers = new Headers(secHeaders)
  headers.set("X-Request-Id", requestId)
  headers.set("Location", "/")
  headers.set("Set-Cookie", `${LOCAL_TOKEN_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`)
  return new Response(null, { status: 303, headers })
}
