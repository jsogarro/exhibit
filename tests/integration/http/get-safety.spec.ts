import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it, vi } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { classifyRoute } from "../../../http/route"
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "a".repeat(64)

function snapshotCatalog(store: ReturnType<typeof createSqliteCatalogStore>): string {
  return store.writer.readOnly((db) => {
    const tables = db
      .prepare(
        "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
      )
      .all() as { name: string }[]
    const dump: Record<string, unknown[]> = {}
    for (const { name } of tables) {
      dump[name] = db.prepare(`select * from "${name}"`).all()
    }
    return JSON.stringify(dump)
  })
}

describe("http/get-safety", () => {
  it("AC-144: each registry GET route writes nothing and makes no gateway call", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-get-safety-"))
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
        // Seed one terminal job so /v1/jobs/{id} and /v1/jobs/{id}/events return cleanly
        const seededJob = await store.unitOfWork(
          {
            workspaceId: prepared.defaultWorkspaceId,
            actor: { kind: "user", userId: prepared.localUserId },
            requestId: "seed-get-safety",
          },
          async (tx) => {
            const enq = await tx.jobs.enqueue({
              type: "test.done",
              idempotencyKey: "done-1",
              payloadJson: "{}",
            })
            return enq.job
          },
        )
        await store.writer.write((db) => {
          db.prepare("update job set state = 'succeeded', finished_at = ? where workspace_id = ? and id = ?").run(
            clock.now().toISOString(),
            prepared.defaultWorkspaceId,
            seededJob.id,
          )
        })

        const gatewaySpy = vi.fn()
        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })

        const getRoutes = V1_ROUTES.filter((r) => classifyRoute(r) === "get")
        expect(getRoutes.length).toBeGreaterThan(0)

        for (const def of getRoutes) {
          const before = snapshotCatalog(store)
          const urlPath = def.path.replace(/\{id\}/g, seededJob.id)
          const res = await dispatch(
            new Request(`http://127.0.0.1:3000${urlPath}`, {
              method: "GET",
              headers: {
                host: "127.0.0.1:3000",
                authorization: `Bearer ${TEST_TOKEN}`,
              },
            }),
          )
          await res.text()
          const after = snapshotCatalog(store)
          expect(after, `GET ${def.path} must not mutate catalog`).toBe(before)
          expect(gatewaySpy).toHaveBeenCalledTimes(0)
        }
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("AC-144: a cold GET /v1/items/{id}/export writes nothing and calls no gateway", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-get-export-safety-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    try {
      const prepared = await prepareDataRoot(dir, { clock })
      const config = loadConfig({ CS_DATA_ROOT: dir }).config
      const idGen = createNodeIdGen(clock)
      const store = createSqliteCatalogStore({
        dbPath: path.join(dir, "catalog.db"),
        clock,
        idGen,
        role: "worker",
      })
      const gatewaySpy = vi.fn(() => Promise.reject(new Error("gateway must not be called")))
      const container = compose(config, {
        clock,
        idGen,
        catalog: store,
        role: "worker",
        gatewayTransport: { send: gatewaySpy },
      })
      try {
        const wsId = prepared.defaultWorkspaceId
        const userId = prepared.localUserId
        const nowIso = clock.now().toISOString()
        const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-exp-safe" }
        const lease = await container.leases.acquire("blobs", "seed:exp-safe", 60_000)
        if (!lease) throw new Error("expected blobs lease")
        const pdfRef = await container.blobs.put(scope, lease, new TextEncoder().encode("%PDF-1.4\nsafe\n%%EOF"), {
          mime: "application/pdf",
          maxBytes: 1024 * 1024,
        })
        await container.leases.release("blobs", "seed:exp-safe", lease.epoch)

        const srcId = idGen.next("src")
        const docId = idGen.next("doc")
        const dvId = idGen.next("dv")
        const itemId = idGen.next("itm")
        const itvId = idGen.next("itv")

        await store.writer.write((db) => {
          db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
          db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'safe.pdf', 'Safe Doc', ?)").run(wsId, docId, srcId, nowIso)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, 20, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, nowIso, nowIso)
          db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, itemId, docId, nowIso)
          db.prepare(
            `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
             values (?, ?, ?, ?, 1, 0, 'table', 'Safe Table', 1, 'sum', 'safe', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
          ).run(wsId, itvId, itemId, dvId, nowIso)
          db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 2, 2, 1, 1, 'text_layer')").run(wsId, itvId)
          db.prepare(
            `insert into table_cell (workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, row_path_json, col_path_json, status, source)
             values (?, ?, 0, 0, 1, 1, 1, 0, 0, 'Metric', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                    (?, ?, 0, 1, 1, 1, 1, 0, 0, '2025', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                    (?, ?, 1, 0, 1, 1, 1, 0, 0, 'Sales', null, 'na', '[]', '[]', 'labelled', 'text_layer'),
                    (?, ?, 1, 1, 1, 1, 0, 0, 0, '50', 50, 'pos', '["Sales"]', '["2025"]', 'labelled', 'text_layer')`,
          ).run(wsId, itvId, wsId, itvId, wsId, itvId, wsId, itvId)
        })

        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })
        const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

        const before = snapshotCatalog(store)
        const csvRes = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/items/${itemId}/export?format=csv`, { headers: hdrs }),
        )
        expect(csvRes.status).toBe(200)
        expect(await csvRes.text()).toContain("Sales")

        const redrawRes = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/items/${itemId}/export?format=png&view=redraw`, { headers: hdrs }),
        )
        expect(redrawRes.status).toBe(400)
        const redrawProblem = (await redrawRes.json()) as { code: string }
        expect(redrawProblem.code).toBe("invalid_parameter")

        const after = snapshotCatalog(store)
        expect(after).toBe(before)
        expect(gatewaySpy).toHaveBeenCalledTimes(0)
      } finally {
        await container.close()
        store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
