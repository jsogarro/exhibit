import { createHash } from "node:crypto"

import type { Hasher } from "../../domain/ids"

export const nodeHasher: Hasher = {
  sha256(input: string | Uint8Array): string {
    return createHash("sha256").update(input).digest("hex")
  },
}
