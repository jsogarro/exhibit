import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { TxnGuardError, txnGuard } from "../../../core/adapters/txn-guard"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { route } from "../../../http/route"

const TEST_TOKEN = "a".repeat(64)

describe("http/dispatch-tx", () => {
  it("AC-17: a guarded call inside tx throws, outside succeeds, and a failure after the audit write rolls back both rows", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-dispatch-tx-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    try {
      await prepareDataRoot(dir, { clock })
      const config = loadConfig({ CS_DATA_ROOT: dir }).config
      const idGen = createNodeIdGen(clock)
      const store = createSqliteCatalogStore({
        dbPath: path.join(dir, "catalog.db"),
        clock,
        idGen,
      })
      const container = compose(config, { clock, idGen, catalog: store })
      try {
        const guardedGateway = txnGuard(
          { call: () => Promise.resolve({ ok: true }) },
          { name: "Gateway" },
        )

        let sawTxnGuardError = false
        const testRoute = route({
          method: "POST",
          path: "/v1/_test/tx-guard",
          operationId: "testTxGuard",
          permission: "job:write",
          scope: "write",
          rateClass: "write",
          audit: "test.tx.guard",
          body: z.object({ mode: z.enum(["outside", "inside", "fail-after-audit"]) }),
          response: z.object({ ok: z.boolean() }),
          handler: async ({ body, tx }) => {
            if (body.mode === "outside") {
              await guardedGateway.call()
              await tx(async (catalogTx, scope) => {
                await catalogTx.jobs.enqueue({
                  type: "test.outside",
                  idempotencyKey: "outside-1",
                  payloadJson: "{}",
                })
                await catalogTx.audit.append(scope, { action: "test.tx.guard", detailsJson: "{}" })
              })
              return { body: { ok: true } }
            }

            if (body.mode === "inside") {
              await tx(async (catalogTx, scope) => {
                await catalogTx.audit.append(scope, { action: "test.tx.guard", detailsJson: "{}" })
                try {
                  await guardedGateway.call()
                } catch (err) {
                  if (err instanceof TxnGuardError) {
                    sawTxnGuardError = true
                  }
                  throw err
                }
              })
              return { body: { ok: true } }
            }

            await tx(async (catalogTx, scope) => {
              await catalogTx.jobs.enqueue({
                type: "test.rollback",
                idempotencyKey: "rollback-1",
                payloadJson: "{}",
              })
              await catalogTx.audit.append(scope, { action: "test.tx.guard", detailsJson: "{}" })
              throw new Error("boom after audit")
            })
            return { body: { ok: true } }
          },
        })

        const dispatch = createV1Dispatcher({
          routes: [testRoute],
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        const post = (mode: string) =>
          dispatch(
            new Request("http://127.0.0.1:3000/v1/_test/tx-guard", {
              method: "POST",
              headers: {
                host: "127.0.0.1:3000",
                authorization: `Bearer ${TEST_TOKEN}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ mode }),
            }),
          )

        // Outside tx succeeds
        const rOut = await post("outside")
        expect(rOut.status).toBe(200)
        expect(
          store.writer.readOnly((db) => (db.prepare("select count(*) as c from job").get() as { c: number }).c),
        ).toBe(1)
        expect(
          store.writer.readOnly((db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c),
        ).toBe(1)

        // Inside tx throws TxnGuardError and rolls back
        const rIn = await post("inside")
        expect(rIn.status).toBe(500)
        expect(sawTxnGuardError).toBe(true)
        expect(
          store.writer.readOnly((db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c),
        ).toBe(1)

        // Failure after audit write rolls back both job and audit_event rows
        const rFail = await post("fail-after-audit")
        expect(rFail.status).toBe(500)
        expect(
          store.writer.readOnly((db) => (db.prepare("select count(*) as c from job").get() as { c: number }).c),
        ).toBe(1)
        expect(
          store.writer.readOnly((db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c),
        ).toBe(1)
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
