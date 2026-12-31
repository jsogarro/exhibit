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

describe("http/jobs", () => {
  it("api: GET /v1/jobs lists the caller's jobs with keyset paging and GET /v1/jobs/{id} returns one; another workspace's job is 404", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-jobs-"))
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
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

        const myJobIds: string[] = []
        for (let i = 0; i < 5; i += 1) {
          nowMs += 1_000
          const job = await store.unitOfWork(
            {
              workspaceId: prepared.defaultWorkspaceId,
              actor: { kind: "user", userId: prepared.localUserId },
              requestId: `seed-${String(i)}`,
            },
            async (tx) => {
              const enq = await tx.jobs.enqueue({
                type: "test.list",
                idempotencyKey: `k-${String(i)}`,
                payloadJson: "{}",
              })
              return enq.job
            },
          )
          myJobIds.push(job.id)
        }

        const otherJob = await store.unitOfWork(
          {
            workspaceId: otherWsId,
            actor: { kind: "user", userId: prepared.localUserId },
            requestId: "seed-other",
          },
          async (tx) => {
            const enq = await tx.jobs.enqueue({
              type: "test.other",
              idempotencyKey: "other-1",
              payloadJson: "{}",
            })
            return enq.job
          },
        )

        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        const auth = {
          host: "127.0.0.1:3000",
          authorization: `Bearer ${TEST_TOKEN}`,
        }

        const seen: string[] = []
        let cursor: string | null = null
        let pages = 0
        do {
          const qs = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : "?limit=2"
          const res = await dispatch(new Request(`http://127.0.0.1:3000/v1/jobs${qs}`, { headers: auth }))
          expect(res.status).toBe(200)
          const body = (await res.json()) as {
            readonly data: readonly { readonly id: string }[]
            readonly page: { readonly nextCursor: string | null; readonly hasMore: boolean }
          }
          seen.push(...body.data.map((item) => item.id))
          cursor = body.page.nextCursor
          pages += 1
          expect(cursor === null).toBe(!body.page.hasMore)
        } while (cursor !== null)

        expect(pages).toBe(3)
        expect(seen).toHaveLength(5)
        expect(new Set(seen)).toEqual(new Set(myJobIds))
        expect(seen).not.toContain(otherJob.id)

        // Invalid cursor -> 400 invalid_cursor
        const badCursor = await dispatch(
          new Request("http://127.0.0.1:3000/v1/jobs?cursor=tampered-garbage", { headers: auth }),
        )
        expect(badCursor.status).toBe(400)
        expect(((await badCursor.json()) as { code: string }).code).toBe("invalid_cursor")

        // Limit > 100 -> 400
        const bigLimit = await dispatch(
          new Request("http://127.0.0.1:3000/v1/jobs?limit=101", { headers: auth }),
        )
        expect(bigLimit.status).toBe(400)

        const one = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${myJobIds[0]}`, { headers: auth }),
        )
        expect(one.status).toBe(200)
        expect(((await one.json()) as { id: string }).id).toBe(myJobIds[0])

        // Another workspace's job -> 404
        const foreign = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${otherJob.id}`, { headers: auth }),
        )
        expect(foreign.status).toBe(404)
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
