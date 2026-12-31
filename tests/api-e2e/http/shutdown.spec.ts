import http from "node:http"
import * as path from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { systemClock } from "../../../core/adapters/clock"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import {
  startBuiltServer,
  type BuiltServerHandle,
} from "../../helpers/built-server"

describe("api-e2e/shutdown", () => {
  let server: BuiltServerHandle | null = null

  beforeAll(async () => {
    server = await startBuiltServer({ appDir: process.cwd() })
  }, 60_000)

  afterAll(async () => {
    await server?.stop()
  })

  it("AC-23: SIGTERM sends event: shutdown on open streams and the web process exits 0", async () => {
    const active = server
    if (!active) {
      throw new Error("Server not started")
    }
    // Seed an active (queued) job directly in the server's data root
    const idGen = createNodeIdGen(systemClock)
    const store = createSqliteCatalogStore({
      dbPath: path.join(active.dataRoot, "catalog.db"),
      clock: systemClock,
      idGen,
    })
    let jobId: string
    try {
      const boot = await store.ensureLocalBootstrap({
        createIds: () => ({ userId: idGen.next("usr"), workspaceId: idGen.next("ws") }),
        nowIso: systemClock.now().toISOString(),
      })
      const job = await store.unitOfWork(
        {
          workspaceId: boot.workspaceId,
          actor: { kind: "user", userId: boot.userId },
          requestId: "seed-shutdown-sse",
        },
        async (tx) =>
          (
            await tx.jobs.enqueue({
              type: "test.long",
              idempotencyKey: "shutdown-sse-1",
              payloadJson: "{}",
            })
          ).job,
      )
      jobId = job.id
      await store.writer.write((db) => {
        db.prepare(
          "insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'job.queued', '{}')",
        ).run(boot.workspaceId, jobId, systemClock.now().toISOString())
      })
    } finally {
      store.close()
    }

    const received: string[] = []
    let sawFirstEvent!: () => void
    const firstEventReady = new Promise<void>((resolve) => {
      sawFirstEvent = resolve
    })

    const streamDone = new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: active.port,
          path: `/v1/jobs/${jobId}/events`,
          method: "GET",
          headers: {
            Host: `127.0.0.1:${String(active.port)}`,
            Authorization: `Bearer ${active.token}`,
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200)
          res.setEncoding("utf8")
          res.on("data", (chunk: string) => {
            received.push(chunk)
            if (received.join("").includes("event: job.queued")) {
              sawFirstEvent()
            }
          })
          res.on("end", resolve)
          res.on("close", resolve)
        },
      )
      req.on("error", reject)
      req.end()
    })

    await firstEventReady
    active.child.kill("SIGTERM")

    await streamDone
    const exitCode = await active.waitForExit()
    server = null

    expect(received.join("")).toContain("event: shutdown")
    expect(exitCode).toBe(0)

    // Second SIGTERM during drain exits immediately with code 0
    const server2 = await startBuiltServer({ appDir: process.cwd() })
    try {
      // Hit /healthz to ensure instrumentation & container are active
      await fetch(`${server2.url}/healthz`)
      server2.child.kill("SIGTERM")
      server2.child.kill("SIGTERM")
      const exitCode2 = await server2.waitForExit()
      expect(exitCode2).toBe(0)
    } finally {
      await server2.stop()
    }
  }, 60_000)
})
