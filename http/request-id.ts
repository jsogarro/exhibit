import crypto from "node:crypto"

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function resolveRequestId(request: Request): string {
  const incoming = request.headers.get("x-request-id")?.trim()
  if (incoming && UUID_RE.test(incoming)) {
    return incoming
  }
  return crypto.randomUUID()
}
