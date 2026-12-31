import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "a".repeat(64)

function parseSseChunk(chunk: string): { id: number; event: string; data: unknown } | null {
  const lines = chunk.split("\n").filter((l) => l.length > 0 && !l.startsWith(":"))
  if (lines.length === 0) {
    return null
  }
  const idLine = lines.find((l) => l.startsWith("id: "))
  const eventLine = lines.find((l) => l.startsWith("event: "))
  const dataLine = lines.find((l) => l.startsWith("data: "))
  if (!idLine || !eventLine || !dataLine) {
    return null
  }
  return {
    id: Number(idLine.slice(4)),
    event: eventLine.slice(7),
    data: JSON.parse(dataLine.slice(6)),
  }
}

function parseSseFrames(raw: string): { id: number; event: string; data: unknown }[] {
  return raw
    .split("\n\n")
    .map(parseSseChunk)
    .filter((f): f is { id: number; event: string; data: unknown } => f !== null)
}

describe("http/sse", () => {
  it("AC-54: job SSE ids strictly increase and Last-Event-ID replays exactly the later events", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-sse-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    try {
      const prepared = await prepareDataRoot(dir, { clock })
      const config = loadConfig({ CS_DATA_ROOT: dir }).config
      const idGen = createNodeIdGen(clock)
      const store = createSqliteCatalogStore({
        dbPath: path.join(dir, "catalog.db"),
        clock,
        idGen,
      })
      const container = compose(config, { clock, idGen, catalog: store })
      try {
        const otherWsId = await store.createWorkspace({
          slug: "other",
          name: "Other",
          ownerId: prepared.localUserId,
        })

        const job = await store.unitOfWork(
          {
            workspaceId: prepared.defaultWorkspaceId,
            actor: { kind: "user", userId: prepared.localUserId },
            requestId: "seed-sse",
          },
          async (tx) => (await tx.jobs.enqueue({ type: "test.sse", idempotencyKey: "sse-1", payloadJson: "{}" })).job,
        )

        const otherJob = await store.unitOfWork(
          {
            workspaceId: otherWsId,
            actor: { kind: "user", userId: prepared.localUserId },
            requestId: "seed-sse-other",
          },
          async (tx) =>
            (await tx.jobs.enqueue({ type: "test.sse", idempotencyKey: "sse-other", payloadJson: "{}" })).job,
        )

        await store.writer.write((db) => {
          const insert = db.prepare(
            "insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, ?, ?)",
          )
          const at = clock.now().toISOString()
          insert.run(prepared.defaultWorkspaceId, job.id, 1, at, "job.queued", JSON.stringify({ step: 1 }))
          insert.run(prepared.defaultWorkspaceId, job.id, 2, at, "job.started", JSON.stringify({ step: 2 }))
          insert.run(prepared.defaultWorkspaceId, job.id, 3, at, "job.progress", JSON.stringify({ done: 1, total: 2 }))
          insert.run(prepared.defaultWorkspaceId, job.id, 4, at, "job.succeeded", JSON.stringify({ ok: true }))
          db.prepare("update job set state = 'succeeded', finished_at = ? where workspace_id = ? and id = ?").run(
            at,
            prepared.defaultWorkspaceId,
            job.id,
          )
        })

        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        const resFull = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${job.id}/events`, {
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        )
        expect(resFull.status).toBe(200)
        expect(resFull.headers.get("content-type")).toContain("text/event-stream")
        expect(resFull.headers.get("cache-control")).toBe("no-store")
        expect(resFull.headers.get("x-accel-buffering")).toBe("no")
        const framesFull = parseSseFrames(await resFull.text())
        expect(framesFull.map((f) => f.id)).toEqual([1, 2, 3, 4])
        expect(framesFull.map((f) => f.event)).toEqual([
          "job.queued",
          "job.started",
          "job.progress",
          "job.succeeded",
        ])

        // Replay with Last-Event-ID: 2 -> only events 3 and 4
        const resReplay = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${job.id}/events`, {
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
              "last-event-id": "2",
            },
          }),
        )
        expect(resReplay.status).toBe(200)
        const framesReplay = parseSseFrames(await resReplay.text())
        expect(framesReplay.map((f) => f.id)).toEqual([3, 4])

        // Foreign workspace job -> 404
        const resForeign = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${otherJob.id}/events`, {
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        )
        expect(resForeign.status).toBe(404)
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
