import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { nextRunAfter, parseScheduleSpec } from "../../../core/domain/schedule"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import {
  createSqliteLeaseStore,
  createSqliteScheduleStore,
} from "../../../core/adapters/queue-sqlite"
import { createSchedulerLoop } from "../../../worker/scheduler-loop"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("schedule math and DST", () => {
  it("AC-23: daily@02:30 America/New_York runs at the next valid minute in the spring gap and once in the autumn overlap", () => {
    const parsed = parseScheduleSpec("daily@02:30")
    expect(parsed).toEqual({ kind: "daily", hour: 2, minute: 30 })

    // 2026-03-08 is US spring-forward day in America/New_York: 01:59 EST -> 03:00 EDT (02:30 does not exist)
    // 2026-03-08T06:00:00.000Z is 01:00 EST
    const beforeSpringGap = new Date("2026-03-08T06:00:00.000Z")
    const springNext = nextRunAfter("daily@02:30", "America/New_York", beforeSpringGap)
    expect(springNext?.toISOString()).toBe("2026-03-08T07:00:00.000Z") // 03:00 EDT = next valid minute
    if (!springNext) throw new Error("expected springNext")

    // Advancing after the spring run goes to the next day 02:30 EDT (06:30 UTC)
    const dayAfterSpring = nextRunAfter("daily@02:30", "America/New_York", springNext)
    expect(dayAfterSpring?.toISOString()).toBe("2026-03-09T06:30:00.000Z")

    // 2026-11-01 is US autumn fall-back day in America/New_York: 01:00..01:59 occurs twice (EDT then EST)
    // Test daily@01:30 across the overlap: runs once on first occurrence (05:30 UTC = 01:30 EDT), then skips to Nov 2
    const beforeOverlap = new Date("2026-11-01T05:00:00.000Z") // 01:00 EDT
    const firstOverlapRun = nextRunAfter("daily@01:30", "America/New_York", beforeOverlap)
    expect(firstOverlapRun?.toISOString()).toBe("2026-11-01T05:30:00.000Z") // 01:30 EDT (first occurrence)
    if (!firstOverlapRun) throw new Error("expected firstOverlapRun")

    // Immediately after first occurrence (still before second 01:30 EST at 06:30 UTC), next run is Nov 2 01:30 EST (06:30 UTC)
    const afterFirstOverlap = nextRunAfter("daily@01:30", "America/New_York", firstOverlapRun)
    expect(afterFirstOverlap?.toISOString()).toBe("2026-11-02T06:30:00.000Z")

    // Also verify daily@02:30 on autumn fall-back day runs once at 02:30 EST (07:30 UTC)
    const beforeFall230 = new Date("2026-11-01T05:00:00.000Z")
    const fall230 = nextRunAfter("daily@02:30", "America/New_York", beforeFall230)
    expect(fall230?.toISOString()).toBe("2026-11-01T07:30:00.000Z")
    if (!fall230) throw new Error("expected fall230")
    const dayAfterFall230 = nextRunAfter("daily@02:30", "America/New_York", fall230)
    expect(dayAfterFall230?.toISOString()).toBe("2026-11-02T07:30:00.000Z")

    // Verify hourly, weekly, and on_ingest
    expect(nextRunAfter("on_ingest", "UTC", beforeSpringGap)).toBeNull()
    expect(nextRunAfter("hourly", "UTC", new Date("2026-03-08T06:15:00.000Z"))?.toISOString()).toBe(
      "2026-03-08T07:00:00.000Z",
    )
    // 2026-03-08 is Sunday; weekly@MON 02:30 in UTC -> 2026-03-09T02:30:00.000Z
    expect(nextRunAfter("weekly@MON 02:30", "UTC", new Date("2026-03-08T06:00:00.000Z"))?.toISOString()).toBe(
      "2026-03-09T02:30:00.000Z",
    )

    // Invalid schedule specs are rejected
    expect(() => parseScheduleSpec("daily@25:00")).toThrow(/Invalid daily/)
    expect(() => parseScheduleSpec("weekly@MON 24:60")).toThrow(/Invalid weekly/)
    expect(() => parseScheduleSpec("*/5 * * * *")).toThrow(/Unsupported schedule/)
  })

  it("AC-23: two scheduler loops enqueue each due schedule once; a 3-day outage runs a daily schedule once", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-sched-loop-"))
    try {
      let nowMs = Date.parse("2026-12-24T02:05:00.000Z")
      const clock = { now: () => new Date(nowMs) }
      const idGen = createIdGen(clock, seededEntropy(141))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
      })
      const leases = createSqliteLeaseStore({ writer: store.writer, clock })
      const schedules = createSqliteScheduleStore({ writer: store.writer, clock, idGen })

      try {
        await schedules.create({
          workspaceId: prep.defaultWorkspaceId,
          kind: "blobs.gc",
          spec: "daily@02:00",
          timezone: "UTC",
          nextRunAt: "2026-12-24T02:00:00.000Z",
        })

        const loopA = createSchedulerLoop({
          ownerId: "scheduler-A",
          leases,
          schedules,
          clock,
        })
        const loopB = createSchedulerLoop({
          ownerId: "scheduler-B",
          leases,
          schedules,
          clock,
        })

        // Both loops tick concurrently -> only the scheduler lease holder runs and enqueues 1 job
        const [resA, resB] = await Promise.all([loopA.tick(), loopB.tick()])
        expect(resA.enqueued + resB.enqueued).toBe(1)
        expect(resA.acquired !== resB.acquired).toBe(true)

        const jobsDay1 = await store.read.jobs.list({
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "system", component: "test" },
          requestId: "req-s1",
        })
        expect(jobsDay1).toHaveLength(1)

        // Simulate a 3-day outage (now jumps from Dec 24 02:05 to Dec 27 10:00; missed Dec 25, 26, 27 02:00)
        nowMs = Date.parse("2026-12-27T10:00:00.000Z")
        await loopA.release()
        await loopB.release()
        const outageRes = await loopA.tick()
        expect(outageRes.enqueued).toBe(1)

        // Ticking again immediately produces 0 jobs because next_run_at jumped strictly past now to Dec 28 02:00
        const followUp = await loopA.tick()
        expect(followUp.enqueued).toBe(0)

        const schedRows = await schedules.list(prep.defaultWorkspaceId)
        expect(schedRows[0].nextRunAt).toBe("2026-12-28T02:00:00.000Z")

        const jobsAfterOutage = await store.read.jobs.list({
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "system", component: "test" },
          requestId: "req-s2",
        })
        expect(jobsAfterOutage).toHaveLength(2)

        await loopA.release()
        await loopB.release()
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
