import { normalizeTitleFingerprint } from "../../core/domain/matching/items"
import { GoldRefSchema, type GoldRef } from "../charts/gold"

export interface CatalogRegion extends Omit<GoldRef, "titleFingerprint"> {
  readonly id: string
  readonly title: string
}

export function resolveGoldRef(input: GoldRef, catalog: readonly CatalogRegion[]): string {
  const ref = GoldRefSchema.parse(input)
  const matches = catalog.filter(item => item.docSha256 === ref.docSha256
    && item.page === ref.page && item.regionOrdinal === ref.regionOrdinal)
  if (matches.length !== 1 || normalizeTitleFingerprint(matches[0].title) !== ref.titleFingerprint) {
    throw new Error(`Unresolved gold ref at ${ref.docSha256}/${String(ref.page)}/${String(ref.regionOrdinal)}`)
  }
  return matches[0].id
}
