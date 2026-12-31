export interface CursorSigner {
  sign(payload: string): string
  verify(payload: string, signature: string): boolean
}

export class InvalidCursorError extends Error {
  readonly code = "invalid_cursor"
  constructor(message = "Invalid pagination cursor") {
    super(message)
    this.name = "InvalidCursorError"
  }
}

function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input)
  let binary = ""
  for (const b of bytes) {
    binary += String.fromCharCode(b)
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "")
}

function fromBase64Url(input: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new InvalidCursorError()
  }
  const padded = input.replaceAll("-", "+").replaceAll("_", "/")
  const padLen = (4 - (padded.length % 4)) % 4
  const binary = atob(`${padded}${"=".repeat(padLen)}`)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
}

export function encodeCursor(payload: Record<string, unknown>, signer: CursorSigner): string {
  const body = toBase64Url(JSON.stringify(payload))
  const sig = signer.sign(body)
  return `${body}.${sig}`
}

export function decodeCursor(
  cursor: string,
  signer: CursorSigner,
): Record<string, unknown> {
  const dotIdx = cursor.indexOf(".")
  if (dotIdx <= 0 || dotIdx !== cursor.lastIndexOf(".")) {
    throw new InvalidCursorError()
  }
  const body = cursor.slice(0, dotIdx)
  const sig = cursor.slice(dotIdx + 1)
  if (sig.length === 0 || !signer.verify(body, sig)) {
    throw new InvalidCursorError()
  }
  try {
    const parsed = JSON.parse(fromBase64Url(body)) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new InvalidCursorError()
    }
    return parsed as Record<string, unknown>
  } catch (err) {
    if (err instanceof InvalidCursorError) throw err
    throw new InvalidCursorError()
  }
}
