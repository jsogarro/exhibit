import type { Clock } from "./clock"

export const PREFIX_TABLE_MAP = {
  ws: "workspace",
  usr: "app_user",
  key: "api_key",
  shr: "share_link",
  src: "source",
  up: "inbox_item",
  upb: "upload_batch",
  doc: "document",
  dv: "document_version",
  itm: "item",
  itv: "item_version",
  fam: "chart_family",
  lin: "series_lineage",
  col: "collection",
  cmb: "collection_member",
  dash: "dashboard",
  dbv: "dashboard_version",
  rpt: "report",
  rpv: "report_version",
  ask: "ask",
  cnv: "conversation",
  trn: "conversation_turn",
  dsp: "conversation_dispatch",
  cmt: "comment",
  svs: "saved_search",
  alr: "alert_rule",
  aev: "alert_event",
  ntf: "notification",
  chn: "channel",
  dlv: "delivery",
  job: "job",
  ast: "asset",
  exp: "export",
  prp: "dashboard_proposal",
  ses: "session",
  sch: "schedule",
  ldg: "usage_ledger",
  rsv: "usage_reservation",
  aud: "audit_event",
  tmb: "tombstone",
  pub: "publisher",
  pser: "publication_series",
  edn: "edition",
  art: "extraction_artifact",
  imt: "item_match",
  ser: "series",
  cor: "correction",
  chg: "series_change",
} as const

export type Prefix = keyof typeof PREFIX_TABLE_MAP

export type Id<P extends Prefix> = `${P}_${string}`

export const TABLE_PREFIX_MAP: Readonly<Record<string, Prefix>> = Object.fromEntries(
  (Object.entries(PREFIX_TABLE_MAP) as [Prefix, string][]).map(([prefix, table]) => [table, prefix]),
)

export const ID_REGEX = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/

export interface EntropySource {
  randomBytes(count: number): Uint8Array
}

export interface Hasher {
  sha256(input: string | Uint8Array): string
}

export interface IdGen {
  next<P extends Prefix>(prefix: P): Id<P>
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

function encodeTime(ms: number): string {
  let value = Math.floor(ms)
  const chars = Array.from<string>({ length: 10 })
  for (let i = 9; i >= 0; i -= 1) {
    chars[i] = CROCKFORD[value % 32]
    value = Math.floor(value / 32)
  }
  return chars.join("")
}

function randomDigits(entropy: EntropySource): Uint8Array {
  const bytes = entropy.randomBytes(10)
  const digits = new Uint8Array(16)
  // Unpack 80 bits (10 bytes) into 16 5-bit Crockford base32 digits
  let bitBuf = 0
  let bitCount = 0
  let outIdx = 0
  for (const byte of bytes) {
    bitBuf = (bitBuf << 8) | byte
    bitCount += 8
    while (bitCount >= 5) {
      bitCount -= 5
      digits[outIdx] = (bitBuf >>> bitCount) & 31
      outIdx += 1
    }
  }
  return digits
}

function incrementDigits(digits: Uint8Array): Uint8Array | null {
  const next = new Uint8Array(digits)
  for (let i = next.length - 1; i >= 0; i -= 1) {
    if (next[i] < 31) {
      next[i] += 1
      return next
    }
    next[i] = 0
  }
  return null
}

function formatDigits(digits: Uint8Array): string {
  let out = ""
  for (const digit of digits) {
    out += CROCKFORD[digit]
  }
  return out
}

export function createIdGen(clock: Clock, entropy: EntropySource): IdGen {
  let lastMs = -1
  let lastDigits: Uint8Array | null = null

  return {
    next<P extends Prefix>(prefix: P): Id<P> {
      const nowMs = clock.now().getTime()
      let ms = nowMs
      if (ms <= lastMs && lastDigits !== null) {
        ms = lastMs
        const incremented = incrementDigits(lastDigits)
        if (incremented === null) {
          ms = lastMs + 1
          lastDigits = randomDigits(entropy)
        } else {
          lastDigits = incremented
        }
      } else {
        lastDigits = randomDigits(entropy)
      }
      lastMs = ms
      return `${prefix}_${encodeTime(ms)}${formatDigits(lastDigits)}` as Id<P>
    },
  }
}
