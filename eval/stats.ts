import {
  adopt,
  type PairedOutcome,
  pairedOutcome,
  wilson,
  type WilsonInterval,
  Z_95,
} from "../core/domain/stats"

export { adopt, pairedOutcome, wilson, Z_95 }
export type { PairedOutcome, WilsonInterval }

export interface StatInterval {
  readonly point: number
  readonly low: number
  readonly high: number
  readonly n: number
}

export interface BootstrapOptions {
  readonly resamples?: number
  readonly seed?: number
  readonly alpha?: number
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function wilsonInterval(k: number, n: number): StatInterval {
  if (n === 0) {
    return { point: 0, low: 0, high: 1, n: 0 }
  }
  const [low, high] = wilson(k, n)
  return { point: k / n, low, high, n }
}

export function quantile(values: readonly number[], p: number): number {
  if (p < 0 || p > 1 || Number.isNaN(p)) {
    throw new RangeError(`quantile p must be in [0, 1] (got ${String(p)})`)
  }
  if (values.length === 0) {
    return 0
  }
  const sorted = values.toSorted((a, b) => a - b)
  if (sorted.length === 1) {
    return sorted[0]
  }
  const pos = p * (sorted.length - 1)
  const loIdx = Math.floor(pos)
  const hiIdx = Math.ceil(pos)
  const frac = pos - loIdx
  return sorted[loIdx] + frac * (sorted[hiIdx] - sorted[loIdx])
}

export function bootstrapInterval(
  values: readonly number[],
  stat: (sample: readonly number[]) => number,
  options?: BootstrapOptions,
): StatInterval {
  const n = values.length
  if (n === 0) {
    return { point: 0, low: 0, high: 0, n: 0 }
  }
  const resamples = options?.resamples ?? 1000
  const seed = options?.seed ?? 42
  const alpha = options?.alpha ?? 0.05
  const rng = createMulberry32(seed)
  const estimates: number[] = []
  const sample = Array.from({ length: n }, () => 0)

  for (let r = 0; r < resamples; r += 1) {
    for (let i = 0; i < n; i += 1) {
      sample[i] = values[Math.floor(rng() * n)]
    }
    estimates.push(stat(sample))
  }

  return {
    point: stat(values),
    low: quantile(estimates, alpha / 2),
    high: quantile(estimates, 1 - alpha / 2),
    n,
  }
}

export function pairedDiffWilsonLowerBound(
  wins: number,
  losses: number,
  total: number,
): number {
  if (total <= 0 || wins + losses === 0) {
    return 0
  }
  const discordant = wins + losses
  const [winShareLo] = wilson(wins, discordant)
  return (((2 * winShareLo - 1) * discordant) / total) * 100
}

interface PairedQuery {
  readonly candidate: number
  readonly baseline: number
  readonly shape: string
  readonly queryClass: string
}

function tally(queries: readonly PairedQuery[]) {
  return pairedOutcome(queries.map(q => q.candidate), queries.map(q => q.baseline))
}

export function pairedGate(queries: readonly PairedQuery[]) {
  const total = tally(queries)
  const slices = (["shape", "queryClass"] as const).flatMap(axis =>
    [...new Set(queries.map(q => q[axis]))].map(value => {
      const outcome = tally(queries.filter(q => q[axis] === value))
      const discordant = outcome.wins + outcome.losses
      const regressed = discordant > 0 && wilson(outcome.losses, discordant)[0] > 0.5
      return { axis, value, ...outcome, regressed }
    }))
  return { total, slices, adopt: adopt(total) && !slices.some(slice => slice.regressed) }
}

// Each draw selects a whole document. The statistic remains the item-weighted mean.
export function clusterBootstrap(clusters: readonly (readonly number[])[], seed = 42): StatInterval {
  if (!clusters.length || clusters.some(values => !values.length)) throw new RangeError("Expected non-empty document clusters")
  const totals = clusters.map(values => values.reduce((sum, value) => sum + value, 0))
  const ids = clusters.map((_, index) => index)
  return bootstrapInterval(ids, sample => {
    let sum = 0
    let count = 0
    for (const index of sample) {
      sum += totals[index]
      count += clusters[index].length
    }
    return sum / count
  }, { resamples: 10_000, seed })
}
