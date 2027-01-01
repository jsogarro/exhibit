import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { assertIdsOnlyDetails } from "../../../core/application/audit"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { classifyRoute, route } from "../../../http/route"
import { V1_ROUTES } from "../../../http/routes"
import { createFixtureConfigDir } from "../../helpers/fixture-config"
import { addSyntheticChatProofsToTempConfig } from "../chat/helpers"
import type { MutationSample } from "./mutations/jobs"

const TEST_TOKEN = "a".repeat(64)

async function loadMutationSamples(): Promise<MutationSample[]> {
  const dir = path.resolve(process.cwd(), "tests/integration/http/mutations")
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .toSorted()
  const samples: MutationSample[] = []
  for (const file of files) {
    const mod = (await import(pathToFileURL(path.join(dir, file)).href)) as {
      readonly mutationSamples?: readonly MutationSample[]
    }
    if (mod.mutationSamples) {
      samples.push(...mod.mutationSamples)
    }
  }
  return samples
}

async function verifyMutatingRouteSample(params: {
  readonly r: (typeof V1_ROUTES)[number]
  readonly sample: MutationSample
  readonly store: ReturnType<typeof createSqliteCatalogStore>
  readonly workspaceId: Awaited<ReturnType<typeof prepareDataRoot>>["defaultWorkspaceId"]
  readonly userId: Awaited<ReturnType<typeof prepareDataRoot>>["localUserId"]
  readonly dispatch: ReturnType<typeof createV1Dispatcher>
}): Promise<void> {
  const { r, sample, store, workspaceId, userId, dispatch } = params
  const preparedReq = await sample.prepare({ store, workspaceId, userId })
  const beforeCount = store.writer.readOnly(
    (db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c,
  )
  const idemKey = `audit-real-${r.operationId}-00000001`
  const rawBody = (preparedReq as { readonly rawBody?: Uint8Array }).rawBody
  const contentType = (preparedReq as { readonly contentType?: string }).contentType
  const extraHeaders = (preparedReq as { readonly headers?: Readonly<Record<string, string>> }).headers
  const makeRequest = (): Request => {
    const headers: Record<string, string> = {
      host: "127.0.0.1:3000",
      authorization: `Bearer ${TEST_TOKEN}`,
      "idempotency-key": idemKey,
      ...extraHeaders,
    }
    let bodyInit: BodyInit | undefined
    if (rawBody !== undefined) {
      headers["content-type"] = contentType ?? "application/octet-stream"
      bodyInit = Buffer.from(rawBody)
    } else if (preparedReq.body !== undefined) {
      headers["content-type"] = "application/json"
      bodyInit = JSON.stringify(preparedReq.body)
    }
    return new Request(`http://127.0.0.1:3000${preparedReq.urlPath}`, {
      method: r.method,
      headers,
      ...(bodyInit === undefined ? {} : { body: bodyInit }),
    })
  }
  const res1 = await dispatch(makeRequest())
  expect(res1.status).toBeLessThan(300)

  const afterRows = store.writer.readOnly(
    (db) =>
      db
        .prepare("select action, details_json, request_id from audit_event order by seq asc")
        .all() as { action: string; details_json: string; request_id: string }[],
  )
  expect(afterRows.length).toBe(beforeCount + 1)
  const latest = afterRows[afterRows.length - 1]
  expect(latest.action).toBe(r.audit)
  expect(latest.request_id).toBe(res1.headers.get("x-request-id"))
  expect(() => {
    assertIdsOnlyDetails(JSON.parse(latest.details_json) as Record<string, unknown>)
  }).not.toThrow()

  const res2 = await dispatch(makeRequest())
  expect(res2.headers.get("idempotent-replayed")).toBe("true")
  const afterReplay = store.writer.readOnly(
    (db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c,
  )
  expect(afterReplay).toBe(beforeCount + 1)
}

describe("http/audit-real", () => {
  it("AC-17: every registered mutating route, called through compose() with fake external adapters, writes exactly one ids-only audit_event on success and none on rollback or idempotent replay", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-audit-real-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const fixture = createFixtureConfigDir({ fixtureDirs: ["tests/fixtures/routes-answer"] })
    addSyntheticChatProofsToTempConfig(fixture.configDir, fixture.runsDir)
    try {
      const prepared = await prepareDataRoot(dir, { clock })
      const config = loadConfig({
        CS_DATA_ROOT: dir,
        CS_CONFIG_DIR: fixture.configDir,
        OPENROUTER_API_KEY: "test-placeholder-token-1234",
        CS_CHAT_MAX_USD_PER_TURN: "0.25",
        CS_CHAT_MAX_USD_PER_THREAD: "0.50",
      }).config
      const idGen = createNodeIdGen(clock)
      const store = createSqliteCatalogStore({
        dbPath: path.join(dir, "catalog.db"),
        clock,
        idGen,
      })
      const container = compose(config, { clock, idGen, catalog: store })
      try {
        const samples = await loadMutationSamples()
        const sampleByOp = new Map(samples.map((s) => [s.operationId, s]))

        const mutatingRoutes = V1_ROUTES.filter((r) => classifyRoute(r) === "mutating")
        expect(mutatingRoutes.length).toBeGreaterThan(0)
        for (const r of mutatingRoutes) {
          expect(
            sampleByOp.has(r.operationId),
            `mutating route ${r.method} ${r.path} (${r.operationId}) must have a sample under tests/integration/http/mutations/*.ts`,
          ).toBe(true)
        }

        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        for (const r of mutatingRoutes) {
          const sample = sampleByOp.get(r.operationId)
          expect(sample).toBeDefined()
          await verifyMutatingRouteSample({
            r,
            sample: sample ?? { operationId: r.operationId, method: r.method, path: r.path, prepare: () => Promise.resolve({ urlPath: r.path }) },
            store,
            workspaceId: prepared.defaultWorkspaceId,
            userId: prepared.localUserId,
            dispatch,
          })
        }

        // Rollback and dryRun checks
        const rollbackAndDryRunRoutes = [
          route({
            method: "POST",
            path: "/v1/_test/rollback",
            operationId: "testRollback",
            permission: "job:write",
            scope: "write",
            rateClass: "write",
            audit: "test.rollback",
            body: z.object({ dryRun: z.boolean().optional() }),
            response: z.object({ ok: z.boolean() }),
            dryRunHandler: () => Promise.resolve({ body: { ok: true } }),
            handler: async ({ tx }) => {
              await tx(async (catalogTx, scope) => {
                await catalogTx.audit.append(scope, { action: "test.rollback", detailsJson: "{}" })
                throw new Error("rollback after audit")
              })
              return { body: { ok: true } }
            },
          }),
        ]
        const extraDispatch = createV1Dispatcher({
          routes: rollbackAndDryRunRoutes,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        const countBeforeRollback = store.writer.readOnly(
          (db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c,
        )
        const rbRes = await extraDispatch(
          new Request("http://127.0.0.1:3000/v1/_test/rollback", {
            method: "POST",
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({}),
          }),
        )
        expect(rbRes.status).toBe(500)
        expect(
          store.writer.readOnly(
            (db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c,
          ),
        ).toBe(countBeforeRollback)

        // dryRun returns before opening a transaction and writes no audit_event
        const dryRes = await extraDispatch(
          new Request("http://127.0.0.1:3000/v1/_test/rollback", {
            method: "POST",
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ dryRun: true }),
          }),
        )
        expect(dryRes.status).toBe(200)
        expect(
          store.writer.readOnly(
            (db) => (db.prepare("select count(*) as c from audit_event").get() as { c: number }).c,
          ),
        ).toBe(countBeforeRollback)
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
      fixture.cleanup()
    }
  })
})
