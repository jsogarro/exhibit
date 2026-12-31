export const Z_95 = 1.959963984540054

export type WilsonInterval = readonly [number, number]

export interface PairedOutcome {
  readonly wins: number
  readonly losses: number
  readonly ties: number
}

export function wilson(k: number, n: number): WilsonInterval {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n <= 0 || k < 0 || k > n) {
    throw new RangeError(
      `wilson requires integers with 0 <= k <= n and n > 0 (got k=${String(k)}, n=${String(n)})`,
    )
  }
  const z2 = Z_95 * Z_95
  const denom = n + z2
  const center = (k + z2 / 2) / denom
  const half = (Z_95 * Math.sqrt((k * (n - k)) / n + z2 / 4)) / denom
  return [Math.max(0, center - half), Math.min(1, center + half)]
}

export function pairedOutcome(rrA: readonly number[], rrB: readonly number[]): PairedOutcome {
  if (rrA.length !== rrB.length) {
    throw new Error(
      `pairedOutcome requires equal-length arrays (got ${String(rrA.length)} and ${String(rrB.length)})`,
    )
  }
  let wins = 0
  let losses = 0
  let ties = 0
  for (let i = 0; i < rrA.length; i += 1) {
    if (rrA[i] > rrB[i]) {
      wins += 1
    } else if (rrA[i] < rrB[i]) {
      losses += 1
    } else {
      ties += 1
    }
  }
  return { wins, losses, ties }
}

export function adopt(outcome: { readonly wins: number; readonly losses: number }): boolean {
  const { wins, losses } = outcome
  if (!Number.isInteger(wins) || !Number.isInteger(losses) || wins < 0 || losses < 0) {
    throw new RangeError("adopt requires non-negative integer wins and losses")
  }
  if (wins < 2 * losses || wins - losses < 4) {
    return false
  }
  const [lo] = wilson(wins, wins + losses)
  return lo > 0.5
}
