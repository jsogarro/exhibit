import {
  GatewayError,
  type GatewayTransport,
  type TransportRequest,
  type TransportResponse,
} from "../../application/ports/gateway"
import type { Task } from "../../domain/ai/tasks"

export interface RecordedEntry {
  readonly schemaVersion: "cs.recording/1"
  readonly task: Task
  readonly ruleId: string
  readonly rowVersion: string
  readonly inputSha256: string
  readonly cacheKey?: string
  readonly model: string
  readonly response: TransportResponse
}

export class StaleRecordingError extends GatewayError {
  readonly expectedRowVersion: string
  readonly recordedRowVersion: string

  constructor(ruleId: string, expectedRowVersion: string, recordedRowVersion: string) {
    super(
      "stale_recording",
      `Recording for rule "${ruleId}" has stale rowVersion "${recordedRowVersion}" (expected "${expectedRowVersion}")`,
      { fallbackReason: "policy" },
    )
    this.name = "StaleRecordingError"
    this.expectedRowVersion = expectedRowVersion
    this.recordedRowVersion = recordedRowVersion
  }
}

export interface RecordedTransportOptions {
  readonly recordings: readonly RecordedEntry[]
}

export function createRecordedGatewayTransport(options: RecordedTransportOptions): GatewayTransport {
  const byCacheKey = new Map<string, RecordedEntry>()
  const byTaskInput = new Map<string, RecordedEntry>()

  for (const rec of options.recordings) {
    if (rec.cacheKey) {
      byCacheKey.set(rec.cacheKey, rec)
    }
    byTaskInput.set(`${rec.task}\0${rec.ruleId}\0${rec.inputSha256}`, rec)
  }

  return {
    send(req: TransportRequest): Promise<TransportResponse> {
      const exact = byCacheKey.get(req.cacheKey)
      if (exact) {
        if (exact.rowVersion !== req.rowVersion) {
          return Promise.reject(
            new StaleRecordingError(req.ruleId, req.rowVersion, exact.rowVersion),
          )
        }
        return Promise.resolve({ ...exact.response })
      }

      const fallbackMatch = byTaskInput.get(`${req.task}\0${req.ruleId}\0${req.inputSha256}`)
      if (fallbackMatch) {
        if (fallbackMatch.rowVersion !== req.rowVersion) {
          return Promise.reject(
            new StaleRecordingError(req.ruleId, req.rowVersion, fallbackMatch.rowVersion),
          )
        }
        return Promise.resolve({ ...fallbackMatch.response })
      }

      return Promise.reject(
        new GatewayError(
          "stale_recording",
          `No T1 recording matched task="${req.task}" ruleId="${req.ruleId}" cacheKey="${req.cacheKey}"`,
          { fallbackReason: "policy" },
        ),
      )
    },
  }
}
