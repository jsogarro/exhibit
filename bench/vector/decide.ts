import { adopt, wilson, type WilsonInterval } from "../../core/domain/stats"

export const OSS_GATE_THRESHOLDS = {
  g3UnfilteredRecallAt10Min: 0.98,
  g3Filtered1PctRecallAt10Min: 0.95,
  g4P95MaxMs: 100,
  g5Rebuild50kMaxMs: 300_000,
  g6NumberHitAt1Numerator: 7,
  g6NumberHitAt1Denominator: 10,
} as const

export interface FtsNumberHitMetric { readonly hits: number; readonly total: number }

export interface CandidateMetrics {
  readonly candidate: string
  readonly permissiveLicense: boolean
  readonly noExtraDaemon: boolean
  readonly recallUnfilteredAt10: number
  readonly recallFiltered1PctAt10: number
  readonly p95MsAt50k5Clients: number
  readonly rebuild50kMs: number
  readonly ftsNumberHitAt1: FtsNumberHitMetric
}

export interface GateOutcome { readonly passed: boolean; readonly detail: string }
export interface G6Outcome extends GateOutcome {
  readonly hitAt1: number
  readonly wilsonInterval: WilsonInterval
}
export type CandidateVerdict = "accept" | "escalate_to_owner" | "reject"

export interface CandidateDecision {
  readonly candidate: string
  readonly verdict: CandidateVerdict
  readonly gates: {
    readonly g1: GateOutcome
    readonly g2: GateOutcome
    readonly g3: GateOutcome
    readonly g4: GateOutcome
    readonly g5: GateOutcome
    readonly g6: G6Outcome
  }
}

export interface G6bSliceOutcome { readonly name: string; readonly wins: number; readonly losses: number }
export interface G6bInput {
  readonly wins: number
  readonly losses: number
  readonly ties: number
  readonly slices: readonly G6bSliceOutcome[]
}
export interface G6bDecision {
  readonly switchTokenizer: boolean
  readonly wilsonLower: number
  readonly regressedSlices: readonly string[]
}
export interface OssDecision {
  readonly verdict: CandidateVerdict
  readonly selectedCandidate: string | null
  readonly evaluations: readonly CandidateDecision[]
}

export function evaluateG6(metric: FtsNumberHitMetric): G6Outcome {
  const { hits, total } = metric
  const passed =
    hits * OSS_GATE_THRESHOLDS.g6NumberHitAt1Denominator >=
    OSS_GATE_THRESHOLDS.g6NumberHitAt1Numerator * total
  return {
    passed,
    hitAt1: hits / total,
    wilsonInterval: wilson(hits, total),
    detail: `hit@1=${String(hits)}/${String(total)}`,
  }
}

function classifyVerdict(gates: CandidateDecision["gates"]): CandidateVerdict {
  if (!gates.g1.passed || !gates.g2.passed) {
    return "reject"
  }
  return gates.g3.passed && gates.g4.passed && gates.g5.passed && gates.g6.passed
    ? "accept"
    : "escalate_to_owner"
}

export function decideCandidate(metrics: CandidateMetrics): CandidateDecision {
  const g1: GateOutcome = {
    passed: metrics.permissiveLicense,
    detail: metrics.permissiveLicense ? "permissive OSI license" : "non-permissive license",
  }
  const g2: GateOutcome = {
    passed: metrics.noExtraDaemon,
    detail: metrics.noExtraDaemon ? "in-process, no extra daemon" : "requires extra daemon",
  }
  const g3Passed =
    metrics.recallUnfilteredAt10 >= OSS_GATE_THRESHOLDS.g3UnfilteredRecallAt10Min &&
    metrics.recallFiltered1PctAt10 >= OSS_GATE_THRESHOLDS.g3Filtered1PctRecallAt10Min
  const g3: GateOutcome = {
    passed: g3Passed,
    detail: `unfiltered=${String(metrics.recallUnfilteredAt10)}, filtered1Pct=${String(metrics.recallFiltered1PctAt10)}`,
  }
  const g4Passed = metrics.p95MsAt50k5Clients <= OSS_GATE_THRESHOLDS.g4P95MaxMs
  const g4: GateOutcome = { passed: g4Passed, detail: `p95=${String(metrics.p95MsAt50k5Clients)}ms` }
  const g5Passed = metrics.rebuild50kMs <= OSS_GATE_THRESHOLDS.g5Rebuild50kMaxMs
  const g5: GateOutcome = { passed: g5Passed, detail: `rebuild=${String(metrics.rebuild50kMs)}ms` }
  const g6 = evaluateG6(metrics.ftsNumberHitAt1)
  const gates = { g1, g2, g3, g4, g5, g6 }

  return { candidate: metrics.candidate, verdict: classifyVerdict(gates), gates }
}

export function decideG6b(input: G6bInput): G6bDecision {
  const discordant = input.wins + input.losses
  const wilsonLower = discordant > 0 ? wilson(input.wins, discordant)[0] : 0
  const regressedSlices = input.slices.filter((s) => s.losses > s.wins).map((s) => s.name)
  const switchTokenizer =
    discordant > 0 && adopt({ wins: input.wins, losses: input.losses }) && regressedSlices.length === 0
  return { switchTokenizer, wilsonLower, regressedSlices }
}

export function decideOss(candidates: readonly CandidateMetrics[]): OssDecision {
  const evaluations = candidates.map(decideCandidate)
  const accepted = evaluations.find((e) => e.verdict === "accept")
  if (accepted) {
    return { verdict: "accept", selectedCandidate: accepted.candidate, evaluations }
  }
  const hasEmbeddedCandidate = evaluations.some((e) => e.verdict === "escalate_to_owner")
  return {
    verdict: hasEmbeddedCandidate ? "escalate_to_owner" : "reject",
    selectedCandidate: null,
    evaluations,
  }
}
