export const RELEASE_GATE_ORDER = [
  "AC-138",
  "AC-139",
  "AC-72",
  "AC-73",
  "AC-97",
  "AC-98",
] as const

export type ReleaseGateId = (typeof RELEASE_GATE_ORDER)[number]

export const MAX_GATE_REMOVALS = 3

export type GateExecutionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failingRowId: string; readonly reason?: string }

export interface GateRemovalRecord {
  readonly rowId: string
  readonly failingGate: ReleaseGateId
  readonly previousTableVersion: string
  readonly replacementTableVersion: string
  readonly reason?: string
}

export interface RunReleaseGateLoopDeps {
  readonly getTableVersion: () => string
  readonly runGate: (gate: ReleaseGateId, tableVersion: string) => Promise<GateExecutionResult>
  readonly removeRow: (rowId: string, failingGate: ReleaseGateId) => Promise<string>
  readonly maxRemovals?: number
}

export interface ReleaseGateLoopOutcome {
  readonly status: "passed" | "stopped_max_removals"
  readonly passes: number
  readonly removals: readonly GateRemovalRecord[]
  readonly finalTableVersion: string
}

async function findFirstFailingGate(
  deps: RunReleaseGateLoopDeps,
  tableVersion: string,
): Promise<{ readonly gate: ReleaseGateId; readonly failingRowId: string; readonly reason?: string } | null> {
  for (const gate of RELEASE_GATE_ORDER) {
    const result = await deps.runGate(gate, tableVersion)
    if (!result.ok) {
      return { gate, failingRowId: result.failingRowId, reason: result.reason }
    }
  }
  return null
}

export async function runReleaseGateLoop(
  deps: RunReleaseGateLoopDeps,
): Promise<ReleaseGateLoopOutcome> {
  const maxRemovals = deps.maxRemovals ?? MAX_GATE_REMOVALS
  const removals: GateRemovalRecord[] = []
  let passes = 0

  for (;;) {
    passes += 1
    const tableVersion = deps.getTableVersion()
    const failure = await findFirstFailingGate(deps, tableVersion)
    if (!failure) {
      return { status: "passed", passes, removals, finalTableVersion: tableVersion }
    }

    const replacementTableVersion = await deps.removeRow(failure.failingRowId, failure.gate)
    removals.push({
      rowId: failure.failingRowId,
      failingGate: failure.gate,
      previousTableVersion: tableVersion,
      replacementTableVersion,
      reason: failure.reason,
    })
    if (removals.length >= maxRemovals) {
      return {
        status: "stopped_max_removals",
        passes,
        removals,
        finalTableVersion: deps.getTableVersion(),
      }
    }
  }
}
