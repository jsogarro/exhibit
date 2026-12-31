import crypto from "node:crypto"

export function generateNonce(): string {
  return crypto.randomBytes(16).toString("base64")
}

export function buildCspHeader(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ")
}

export function buildSecurityHeaders(nonce: string = generateNonce()): Record<string, string> {
  return {
    "Content-Security-Policy": buildCspHeader(nonce),
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  }
}

export function applySecurityHeaders(response: Response, nonce?: string): Response {
  const headers = new Headers(response.headers)
  for (const key of Array.from(headers.keys())) {
    if (key.toLowerCase().startsWith("access-control-")) {
      headers.delete(key)
    }
  }
  const sec = buildSecurityHeaders(nonce)
  for (const [key, value] of Object.entries(sec)) {
    if (!headers.has(key) || key === "Content-Security-Policy") {
      headers.set(key, value)
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
