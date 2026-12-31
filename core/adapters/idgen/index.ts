import { randomBytes } from "node:crypto"

import type { Clock } from "../../domain/clock"
import { createIdGen, type EntropySource, type IdGen } from "../../domain/ids"

export const nodeEntropy: EntropySource = {
  randomBytes(count: number): Uint8Array {
    return new Uint8Array(randomBytes(count))
  },
}

export function createNodeIdGen(clock: Clock): IdGen {
  return createIdGen(clock, nodeEntropy)
}
