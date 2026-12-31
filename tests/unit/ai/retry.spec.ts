import { describe, expect, it } from "vitest"

import {
  createStopTracker,
  estimateCost,
  failureReason,
  isLongCooldown,
  isRetryable,
  NoRetryError,
  PAGE_TIMEOUT_MS,
  parseRetryAfterMs,
  RATE_LIMIT_BASE_MS,
  retry,
  retryDelayMs,
  type RetryClock,
} from "../../../core/adapters/gateway-openrouter/retry"

class HttpStatusError extends Error {
  readonly status: number
  readonly retryAfter?: string

  constructor(opts: { readonly message: string; readonly status: number; readonly retryAfter?: string }) {
    super(opts.message)
    this.name = "HttpStatusError"
    this.status = opts.status
    this.retryAfter = opts.retryAfter
  }
}

describe("gateway retry (ported from d816987:lib/ingest/retry.ts)", () => {
  it("gateway: computes retryDelayMs for 429, 5xx, and larger server retry delays", () => {
    const err429 = new HttpStatusError({ message: "rate limited", status: 429 })
    expect(retryDelayMs(err429, 0)).toBe(RATE_LIMIT_BASE_MS)
    expect(retryDelayMs(err429, 1)).toBe(RATE_LIMIT_BASE_MS * 2)

    const err500 = new HttpStatusError({ message: "server error", status: 500 })
    expect(retryDelayMs(err500, 0)).toBe(1_000)
    expect(retryDelayMs(err500, 1)).toBe(2_000)

    const sdkRateLimit = (retryDelay: string, prefix = "") =>
      new HttpStatusError({
        status: 429,
        message: `${prefix}${JSON.stringify({
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }],
          },
        })}`,
      })

    expect(retryDelayMs(sdkRateLimit("34s"), 0)).toBe(34_000)
    expect(retryDelayMs(sdkRateLimit("34.5s", "got status: RESOURCE_EXHAUSTED. "), 0)).toBe(34_500)
    expect(retryDelayMs(sdkRateLimit("5s"), 0)).toBe(RATE_LIMIT_BASE_MS)
    expect(retryDelayMs(sdkRateLimit("60s"), 0)).toBe(PAGE_TIMEOUT_MS)
    expect(retryDelayMs(sdkRateLimit("300s"), 0)).toBe(300_000)
    expect(isRetryable(sdkRateLimit("60s"))).toBe(true)
    expect(isRetryable(sdkRateLimit("300s"))).toBe(false)
    expect(isLongCooldown(sdkRateLimit("300s"))).toBe(true)
    expect(failureReason(sdkRateLimit("300s"))).toBe("rate_limit")

    const deadFields = Object.assign(new HttpStatusError({ message: "429", status: 429 }), {
      retryAfterMs: 45_000,
      retryDelayMs: 45_000,
    })
    expect(retryDelayMs(deadFields, 0)).toBe(RATE_LIMIT_BASE_MS)
  })

  it("gateway: retries 500 and 429 with expected sleeps, stops after 3 attempts, and never retries NoRetryError", async () => {
    const sleeps500: number[] = []
    let calls = 0
    const res = await retry(
      () => {
        calls += 1
        if (calls < 3) {
          return Promise.reject(new HttpStatusError({ message: "boom", status: 500 }))
        }
        return Promise.resolve("ok")
      },
      { sleep: (ms) => { sleeps500.push(ms); return Promise.resolve() } },
    )
    expect(res).toBe("ok")
    expect(calls).toBe(3)
    expect(sleeps500).toEqual([1_000, 2_000])

    const sleeps429: number[] = []
    let calls429 = 0
    await retry(
      () => {
        calls429 += 1
        if (calls429 < 3) {
          return Promise.reject(new HttpStatusError({ message: "limit", status: 429 }))
        }
        return Promise.resolve("ok")
      },
      { sleep: (ms) => { sleeps429.push(ms); return Promise.resolve() } },
    )
    expect(sleeps429).toEqual([15_000, 30_000])

    let failCalls = 0
    await expect(
      retry(
        () => {
          failCalls += 1
          return Promise.reject(new Error("always fails"))
        },
        { sleep: () => Promise.resolve() },
      ),
    ).rejects.toThrow("always fails")
    expect(failCalls).toBe(3)

    let noRetryCalls = 0
    const noRetrySleeps: number[] = []
    await expect(
      retry(
        () => {
          noRetryCalls += 1
          return Promise.reject(new NoRetryError("blocked", { reason: "blocked" }))
        },
        { sleep: (ms) => { noRetrySleeps.push(ms); return Promise.resolve() } },
      ),
    ).rejects.toThrow("blocked")
    expect(noRetryCalls).toBe(1)
    expect(noRetrySleeps).toEqual([])

    let longCooldownCalls = 0
    const longCooldownSleeps: number[] = []
    const longCooldownErr = new HttpStatusError({
      status: 429,
      message: JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "300s" }],
        },
      }),
    })
    await expect(
      retry(
        () => {
          longCooldownCalls += 1
          return Promise.reject(longCooldownErr)
        },
        { sleep: (ms) => { longCooldownSleeps.push(ms); return Promise.resolve() } },
      ),
    ).rejects.toBe(longCooldownErr)
    expect(longCooldownCalls).toBe(1)
    expect(longCooldownSleeps).toEqual([])
    expect(failureReason(longCooldownErr)).toBe("rate_limit")
  })

  it.each<[string, boolean, unknown]>([
    ["HttpStatusError 400", false, new HttpStatusError({ message: "bad", status: 400 })],
    ["HttpStatusError 401", false, new HttpStatusError({ message: "unauth", status: 401 })],
    ["HttpStatusError 403", false, new HttpStatusError({ message: "forbidden", status: 403 })],
    ["HttpStatusError 404", false, new HttpStatusError({ message: "missing", status: 404 })],
    ["HttpStatusError 429", true, new HttpStatusError({ message: "limit", status: 429 })],
    ["HttpStatusError 503", true, new HttpStatusError({ message: "down", status: 503 })],
    ["blocked status", false, Object.assign(new Error("blocked"), { reason: "blocked" })],
    ["safety status", false, Object.assign(new Error("safety"), { reason: "safety" })],
    ["truncated status", false, Object.assign(new Error("truncated"), { reason: "truncated" })],
    ["timeout error", true, Object.assign(new Error("timed out"), { name: "TimeoutError" })],
  ])("gateway: isRetryable(%s) is %s", (_label, expected, error) => {
    expect(isRetryable(error)).toBe(expected)
  })

  it("gateway: stops on five consecutive failures after an ordinary rate limit without cooldown, and stops immediately on a 300s long cooldown", () => {
    const tracker = createStopTracker()
    tracker.recordFailure("rate_limit")
    expect(tracker.stopped).toBe(false)
    tracker.recordSuccess()
    for (let i = 0; i < 4; i += 1) {
      tracker.recordFailure("client_error")
      expect(tracker.stopped).toBe(false)
    }
    tracker.recordFailure("client_error")
    expect(tracker.stopped).toBe(true)
    expect(tracker.cooldownStop).toBe(false)

    const longErr = new HttpStatusError({
      status: 429,
      message: JSON.stringify({
        error: {
          code: 429,
          details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "300s" }],
        },
      }),
    })
    const cooldownTracker = createStopTracker()
    cooldownTracker.recordFailure("rate_limit", longErr)
    expect(cooldownTracker.stopped).toBe(true)
    expect(cooldownTracker.cooldownStop).toBe(true)
  })

  it("gateway: estimateCost computes token cost in USD", () => {
    expect(estimateCost({ in: 1_000_000, out: 500_000 }, { in: 0.1, out: 0.4 })).toBeCloseTo(0.3, 6)
    expect(estimateCost({ in: 0, out: 0 })).toBe(0)
  })

  it("gateway: an OpenRouter 429 with a Retry-After header waits that long", async () => {
    const startMs = Date.parse("2026-12-24T12:00:00.000Z")
    let nowMs = startMs
    const sleptMs: number[] = []
    const fakeClock: RetryClock = {
      now: () => new Date(nowMs),
      sleep: (ms: number) => {
        sleptMs.push(ms)
        nowMs += ms
        return Promise.resolve()
      },
    }

    expect(parseRetryAfterMs("30")).toBe(30_000)
    expect(parseRetryAfterMs("Fri, 24 Dec 2026 12:00:45 GMT", startMs)).toBe(45_000)
    expect(parseRetryAfterMs(null)).toBe(0)

    const wallStart = Date.now()
    let calls = 0
    const result = await retry(
      () => {
        calls += 1
        if (calls === 1) {
          return Promise.reject(new HttpStatusError({ message: "rate limited", status: 429, retryAfter: "30" }))
        }
        return Promise.resolve("recovered")
      },
      { clock: fakeClock },
    )
    const wallElapsed = Date.now() - wallStart

    expect(result).toBe("recovered")
    expect(calls).toBe(2)
    expect(sleptMs).toEqual([30_000])
    expect(nowMs - startMs).toBe(30_000)
    expect(wallElapsed).toBeLessThan(1_000)
  })
})
