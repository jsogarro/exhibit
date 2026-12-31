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

describe("http/jobs-cancel", () => {
  it("api: POST /v1/jobs/{id}/cancel cancels a queued or running job and is 409 for a finished one", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-jobs-cancel-"))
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

        const seedJob = async (wsId: typeof prepared.defaultWorkspaceId, key: string) =>
          store.unitOfWork(
            {
              workspaceId: wsId,
              actor: { kind: "user", userId: prepared.localUserId },
              requestId: `seed-${key}`,
            },
            async (tx) => (await tx.jobs.enqueue({ type: "test.cancel", idempotencyKey: key, payloadJson: "{}" })).job,
          )

        const queuedJob = await seedJob(prepared.defaultWorkspaceId, "queued")
        const runningJob = await seedJob(prepared.defaultWorkspaceId, "running")
        const finishedJob = await seedJob(prepared.defaultWorkspaceId, "finished")
        const foreignJob = await seedJob(otherWsId, "foreign")

        await store.writer.write((db) => {
          db.prepare("update job set state = 'leased', lease_owner = 'w1' where workspace_id = ? and id = ?").run(
            prepared.defaultWorkspaceId,
            runningJob.id,
          )
          db.prepare("update job set state = 'succeeded', finished_at = ? where workspace_id = ? and id = ?").run(
            clock.now().toISOString(),
            prepared.defaultWorkspaceId,
            finishedJob.id,
          )
        })

        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        const postCancel = (id: string) =>
          dispatch(
            new Request(`http://127.0.0.1:3000/v1/jobs/${id}/cancel`, {
              method: "POST",
              headers: {
                host: "127.0.0.1:3000",
                authorization: `Bearer ${TEST_TOKEN}`,
              },
            }),
          )

        // Queued job -> canceled
        const rQueued1 = await postCancel(queuedJob.id)
        expect(rQueued1.status).toBe(200)
        const bQueued1 = (await rQueued1.json()) as { state: string; cancelRequestedAt: string | null }
        expect(bQueued1.state).toBe("canceled")
        expect(bQueued1.cancelRequestedAt).not.toBeNull()

        // Idempotent second cancel on already-canceled job -> 200
        const rQueued2 = await postCancel(queuedJob.id)
        expect(rQueued2.status).toBe(200)
        expect(((await rQueued2.json()) as { state: string }).state).toBe("canceled")

        // Running (leased) job -> cancelRequestedAt set; idempotent on repeat
        const rRunning1 = await postCancel(runningJob.id)
        expect(rRunning1.status).toBe(200)
        const bRunning1 = (await rRunning1.json()) as { state: string; cancelRequestedAt: string | null }
        expect(bRunning1.cancelRequestedAt).not.toBeNull()

        const rRunning2 = await postCancel(runningJob.id)
        expect(rRunning2.status).toBe(200)

        // Finished job -> 409 conflict
        const rFinished = await postCancel(finishedJob.id)
        expect(rFinished.status).toBe(409)
        expect(((await rFinished.json()) as { code: string }).code).toBe("conflict")

        // Foreign workspace job -> 404
        const rForeign = await postCancel(foreignJob.id)
        expect(rForeign.status).toBe(404)
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
