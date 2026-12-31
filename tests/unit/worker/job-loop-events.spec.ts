import { describe, expect, it } from "vitest"

import { createMemoryJobQueue } from "../../../core/adapters/jobs-memory"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { GatewayError } from "../../../core/application/ports/gateway"
import type { JobEventInput } from "../../../core/application/ports/jobs"
import type { Id } from "../../../core/domain/ids"
import { createHandlerRegistry } from "../../../worker/handlers"
import { createWorkerJobLoop, type WorkerQueueLike } from "../../../worker/job-loop"

describe("worker job-loop lifecycle events and error classification", () => {
  it("classifies missing-credentials capability_unavailable as non-retryable and emits terminal events", async () => {
    const clock = { now: () => new Date("2026-12-30T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const baseQueue = createMemoryJobQueue({ clock, idGen })
    const emitted: { readonly jobId: string; readonly event: JobEventInput }[] = []
    let reapCount = 0

    const queue: WorkerQueueLike = {
      ...baseQueue,
      reapExpired: async () => {
        reapCount += 1
        return baseQueue.reapExpired()
      },
      emitEvent: (_scope, id, input) => {
        emitted.push({ jobId: id, event: input })
        return Promise.resolve()
      },
    }

    const wsId = idGen.next("ws")
    const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "req-1" }
    const okJob = (await queue.enqueue(scope, { type: "test.ok", idempotencyKey: "k-ok", payloadJson: "{}" })).job
    const credJob = (await queue.enqueue(scope, { type: "test.cred", idempotencyKey: "k-cred", payloadJson: "{}" })).job
    const cancelJob = (await queue.enqueue(scope, { type: "test.cancel", idempotencyKey: "k-cancel", payloadJson: "{}" })).job

    const registry = createHandlerRegistry()
    registry.register("test.ok", () => Promise.resolve({ ok: true }))
    registry.register("test.cred", () =>
      Promise.reject(new GatewayError("capability_unavailable", "Missing OPENROUTER_API_KEY")),
    )
    registry.register("test.cancel", () => Promise.resolve({ status: "canceled" }))

    const loop = createWorkerJobLoop({
      workerId: "w-events",
      queue,
      registry,
      concurrency: 1,
      pollIntervalMs: 5_000,
      reapIntervalMs: 60_000,
    })

    await loop.tickOnce()
    await loop.tickOnce()
    await loop.tickOnce()

    const byJob = (id: Id<"job">) => emitted.filter((e) => e.jobId === id).map((e) => e.event.stage)
    expect(byJob(okJob.id)).toContain("job.succeeded")
    expect(byJob(credJob.id)).toContain("job.failed")
    expect(byJob(cancelJob.id)).toContain("job.canceled")

    const credFail = emitted.find((e) => e.jobId === credJob.id && e.event.stage === "job.failed")
    expect(credFail?.event.detail).toMatchObject({ code: "capability_unavailable" })

    // Reaps immediately on start() for rapid restart recovery
    loop.start()
    await loop.stop(100)
    expect(reapCount).toBeGreaterThanOrEqual(1)
  })
})
